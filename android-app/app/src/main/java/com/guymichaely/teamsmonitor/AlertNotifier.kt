package com.guymichaely.teamsmonitor

import android.Manifest
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.database.ContentObserver
import android.media.AudioAttributes
import android.media.AudioManager
import android.media.MediaPlayer
import android.media.RingtoneManager
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.provider.Settings
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import java.util.concurrent.atomic.AtomicInteger

/** Shared notification/alarm path for both FCM and WebSocket delivery. */
object AlertNotifier {

    const val CHANNEL_ALERTS = "alerts2" // v2: silent channel; the app plays the alarm itself
    // The agent's notifications without an alarm (user, round 4): the phone's default
    // notification sound, so silent mode, Do Not Disturb and this channel's own settings in
    // Android apply as for any app. Not alerts2, whose settings are immutable and silent.
    const val CHANNEL_NOTIFY = "agent_notify1"
    const val CHANNEL_ALERTS_LEGACY = "alerts"
    const val CHANNEL_SERVICE = "service"
    const val SERVICE_NOTIFICATION_ID = 1
    const val OWNER_ALERT = "alert"

    // Seeded from the clock (seconds), so IDs keep rising after Android kills and restarts the
    // app: a fixed start reused 101 on December 8, 2026, which replaces an alert still in the shade.
    private val nextId = AtomicInteger(((System.currentTimeMillis() / 1000) % 1_000_000_000).toInt() + 100)

    /** The phone's ringer: normal, vibrate or silent (silent and vibrate mute a notification's sound). */
    fun ringerMode(context: Context): String = when (context.getSystemService(AudioManager::class.java)?.ringerMode) {
        AudioManager.RINGER_MODE_SILENT -> "silent"
        AudioManager.RINGER_MODE_VIBRATE -> "vibrate"
        AudioManager.RINGER_MODE_NORMAL -> "normal"
        else -> "unknown"
    }

    /** Channel settings are immutable after creation — get them right here. */
    fun createChannels(context: Context) {
        val nm = context.getSystemService(NotificationManager::class.java) ?: return
        nm.deleteNotificationChannel(CHANNEL_ALERTS_LEGACY)

        val alerts = NotificationChannel(
            CHANNEL_ALERTS,
            context.getString(R.string.channel_alerts),
            NotificationManager.IMPORTANCE_HIGH
        ).apply {
            setSound(null, null)
            enableVibration(true)
            vibrationPattern = longArrayOf(0, 400, 200, 400)
            setBypassDnd(true)
        }

        val service = NotificationChannel(
            CHANNEL_SERVICE,
            context.getString(R.string.channel_service),
            NotificationManager.IMPORTANCE_LOW
        )

        // No setSound: the channel keeps the system's default notification sound.
        val notify = NotificationChannel(
            CHANNEL_NOTIFY,
            context.getString(R.string.channel_notify),
            NotificationManager.IMPORTANCE_HIGH
        )

        nm.createNotificationChannels(listOf(alerts, service, notify))
    }

    private var player: MediaPlayer? = null
    private var playerOwner: String? = null
    private var playerAlertId: String? = null
    private var playbackGeneration = 0L
    private var volumeObserver: ContentObserver? = null
    private var observerContext: Context? = null

    /** UI hook: invoked on the main thread whenever playback starts or stops. */
    @Volatile var onPlaybackChanged: (() -> Unit)? = null

    @Synchronized
    fun playAlarm(
        context: Context,
        volume: Float = 1f,
        durationMs: Long = 8000,
        owner: String = OWNER_ALERT,
        alertId: String? = null
    ) {
        // Teams alerts outrank failure alarms: a failure alarm never replaces a playing
        // Teams alert, while a Teams alert does replace a failure alarm.
        if (owner != OWNER_ALERT && player != null && playerOwner != owner) {
            AppLog.event(
                context,
                "alarm_suppressed",
                "owner=$owner alertId=${alertId.orEmpty()} reason=active_higher_priority_owner:${playerOwner ?: "unknown"}"
            )
            return
        }

        stopAlarm("replaced")
        val generation = ++playbackGeneration
        val sound = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_ALARM)
            ?: Settings.System.DEFAULT_RINGTONE_URI
        val p = MediaPlayer()
        try {
            p.setDataSource(context, sound)
            p.setAudioAttributes(
                AudioAttributes.Builder()
                    .setUsage(AudioAttributes.USAGE_ALARM)
                    .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                    .build()
            )
            p.setVolume(volume, volume)
            p.isLooping = true
            p.prepare()
            p.start()
        } catch (e: Exception) {
            p.release()
            AppLog.event(
                context,
                "alarm_failure",
                "owner=$owner error=${e.javaClass.simpleName}:${e.message ?: ""}"
            )
            throw e
        }
        player = p
        playerOwner = owner
        playerAlertId = alertId
        AppLog.event(
            context,
            "alarm_started",
            "owner=$owner alertId=${alertId.orEmpty()} volume=$volume durationMs=$durationMs"
        )
        val appContext = context.applicationContext
        volumeObserver = object : ContentObserver(Handler(Looper.getMainLooper())) {
            override fun onChange(selfChange: Boolean) {
                if (isAlarmPlaying()) stopAlarm("volume_changed")
            }
        }.also {
            appContext.contentResolver.registerContentObserver(
                Settings.System.CONTENT_URI, true, it
            )
        }
        observerContext = appContext
        notifyPlaybackChanged()
        Handler(Looper.getMainLooper()).postDelayed(
            { stopAlarmIfGeneration(generation, "timeout") },
            durationMs
        )
    }

    @Synchronized
    fun isAlarmPlaying(): Boolean = player?.isPlaying == true

    @Synchronized
    private fun stopAlarmIfGeneration(generation: Long, reason: String) {
        if (generation != playbackGeneration || player == null) return
        stopAlarm(reason)
    }

    @Synchronized
    fun stopAlarm(reason: String = "unspecified") {
        val p = player ?: return
        val logContext = observerContext
        val owner = playerOwner
        val alertId = playerAlertId
        try { p.stop() } catch (_: Exception) { /* already stopped */ }
        p.release()
        player = null
        playerOwner = null
        playerAlertId = null
        playbackGeneration++ // invalidate any timeout belonging to the stopped player
        volumeObserver?.let { observerContext?.contentResolver?.unregisterContentObserver(it) }
        volumeObserver = null
        observerContext = null
        logContext?.let { AppLog.event(it, "alarm_stopped", "owner=${owner ?: "unknown"} alertId=${alertId.orEmpty()} reason=$reason") }
        notifyPlaybackChanged()
    }

    private fun notifyPlaybackChanged() {
        Handler(Looper.getMainLooper()).post { onPlaybackChanged?.invoke() }
    }

    /**
     * Applies the user's alert settings: notification on/off, alarm on/off + screen-on rule.
     * alarm false (the agent chose a notification) never plays the alarm and posts on the
     * agent's notification channel instead.
     */
    fun alert(context: Context, title: String, body: String, alertId: String = "", alarm: Boolean = true) {
        val prefs = Prefs(context)
        val screenOn = context.getSystemService(PowerManager::class.java)?.isInteractive == true
        val alarmWillPlay = alarm && prefs.alarmEnabled && (prefs.alarmWhenScreenOn || !screenOn)
        AppLog.event(
            context,
            "alert_dispatch",
            "alertId=$alertId titleLength=${title.length} bodyLength=${body.length} notifEnabled=${prefs.notifEnabled} alarmEnabled=${prefs.alarmEnabled} screenOn=$screenOn alarmWhenScreenOn=${prefs.alarmWhenScreenOn} alarmRequested=$alarm alarmWillPlay=$alarmWillPlay ringer=${ringerMode(context)} " +
                // Last, so the Events list can read it: "author · chat", never message text.
                "title=${title.replace('\n', ' ')}"
        )
        if (prefs.notifEnabled) show(context, title, body, alertId, if (alarm) CHANNEL_ALERTS else CHANNEL_NOTIFY)
        else AppLog.event(context, "notification_suppressed", "alertId=$alertId reason=app_setting")

        if (!alarm) return
        if (alarmWillPlay) {
            try {
                playAlarm(
                    context,
                    volume = prefs.alarmVolume / 100f,
                    durationMs = prefs.alarmDurationSec * 1000L,
                    owner = OWNER_ALERT,
                    alertId = alertId
                )
            } catch (e: Exception) {
                // An alarm can't announce its own failure: this one only notifies.
                FailureAlert.report(context, FailureAlert.ALARM_FAILED, context.getString(R.string.failure_alarm), alarm = false)
            }
        } else {
            val reason = if (!prefs.alarmEnabled) "app_setting" else "screen_on_rule"
            AppLog.event(context, "alarm_suppressed", "alertId=$alertId reason=$reason")
        }
    }

    fun show(context: Context, title: String, body: String, alertId: String = "", channel: String = CHANNEL_ALERTS) {
        if (Build.VERSION.SDK_INT >= 33 &&
            context.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
        ) {
            AppLog.event(context, "notification_suppressed", "alertId=$alertId reason=permission")
            return
        }

        val compatManager = NotificationManagerCompat.from(context)
        if (!compatManager.areNotificationsEnabled()) {
            AppLog.event(context, "notification_suppressed", "alertId=$alertId reason=os_disabled")
            return
        }
        val nm = context.getSystemService(NotificationManager::class.java)
        if (nm?.getNotificationChannel(channel)?.importance == NotificationManager.IMPORTANCE_NONE) {
            AppLog.event(context, "notification_suppressed", "alertId=$alertId reason=channel_disabled")
            return
        }

        val tap = PendingIntent.getActivity(
            context, 0,
            Intent(context, MainActivity::class.java),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )

        val n = NotificationCompat.Builder(context, channel)
            .setSmallIcon(R.drawable.ic_launcher)
            .setContentTitle(title)
            .setContentText(body)
            .setStyle(NotificationCompat.BigTextStyle().bigText(body))
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setAutoCancel(true)
            .setContentIntent(tap)
            .build()

        val id = nextId.incrementAndGet()
        compatManager.notify(id, n)
        AppLog.event(context, "notification_posted", "id=$id alertId=$alertId titleLength=${title.length} bodyLength=${body.length}")
    }
}
