package com.guymichaely.teamsmonitor

import android.content.Context
import android.content.SharedPreferences

class Prefs(context: Context) {

    private val sp: SharedPreferences =
        context.getSharedPreferences("settings", Context.MODE_PRIVATE)

    fun observe(listener: SharedPreferences.OnSharedPreferenceChangeListener) =
        sp.registerOnSharedPreferenceChangeListener(listener)

    fun stopObserving(listener: SharedPreferences.OnSharedPreferenceChangeListener) =
        sp.unregisterOnSharedPreferenceChangeListener(listener)

    init {
        // Repair the mistaken default if it was saved before the hostname correction.
        if (ServerUrl.normalize(sp.getString(KEY_URL, "").orEmpty()) == "https://guy.guymichaely.com") {
            sp.edit().putString(KEY_URL, DEFAULT_URL).apply()
        }
    }

    var serverUrl: String
        // Also repairs scheme-less URLs saved by an older APK before any caller builds a request.
        get() = ServerUrl.normalize(sp.getString(KEY_URL, DEFAULT_URL) ?: DEFAULT_URL).orEmpty()
        set(value) = sp.edit().putString(KEY_URL, ServerUrl.normalize(value).orEmpty()).apply()

    var token: String
        get() = sp.getString(KEY_TOKEN, DEFAULT_TOKEN) ?: DEFAULT_TOKEN
        set(value) = sp.edit().putString(KEY_TOKEN, value).apply()

    var alertTransport: String
        get() = sp.getString(KEY_ALERT_TRANSPORT, "websocket") ?: "websocket"
        set(value) = sp.edit().putString(KEY_ALERT_TRANSPORT, value).apply()

    var fcmFid: String
        get() = sp.getString(KEY_FCM_FID, "") ?: ""
        set(value) = sp.edit().putString(KEY_FCM_FID, value).apply()

    /** unknown until an authoritative control sync; none means explicitly disabled. */
    var fallbackTransport: String
        get() = sp.getString("fallback_transport", "unknown") ?: "unknown"
        set(value) = sp.edit().putString("fallback_transport", value).apply()

    var fcmRegistrationStatus: String
        get() = sp.getString("fcm_registration_status", "unknown") ?: "unknown"
        set(value) = sp.edit().putString("fcm_registration_status", value).apply()

    var fcmSyncPending: Boolean
        get() = sp.getBoolean(KEY_FCM_SYNC_PENDING, false)
        set(value) = sp.edit().putBoolean(KEY_FCM_SYNC_PENDING, value).apply()

    // Observed server delivery state is presentation-only, never recovery policy.
    var deliveryStatusSnapshot: String
        get() = sp.getString("delivery_status_snapshot", "") ?: ""
        set(value) = sp.edit().putString("delivery_status_snapshot", value).apply()

    var lastFcmReceiptAtMs: Long
        get() = sp.getLong("last_fcm_receipt_at_ms", 0L)
        set(value) = sp.edit().putLong("last_fcm_receipt_at_ms", value).apply()

    var fcmRegistrationUpdatedAtMs: Long
        get() = sp.getLong(KEY_FCM_UPDATED_AT, 0L)
        set(value) = sp.edit().putLong(KEY_FCM_UPDATED_AT, value).apply()

    var websocketRecoveryRequested: Boolean
        get() = sp.getBoolean(KEY_WS_RECOVERY_REQUESTED, false)
        set(value) = sp.edit().putBoolean(KEY_WS_RECOVERY_REQUESTED, value).apply()

    var lastControlSyncAtMs: Long
        get() = sp.getLong(KEY_CONTROL_SYNC_AT, 0L)
        set(value) = sp.edit().putLong(KEY_CONTROL_SYNC_AT, value).apply()

    /** The PC's mode as of the last sync, e.g. "Agent · Confirm with user · dry run"; blank if the PC doesn't say. */
    var pcMode: String
        get() = sp.getString("pc_mode", "") ?: ""
        set(value) = sp.edit().putString("pc_mode", value).apply()

    /** Defaults are usable immediately; an invalid saved URL requires correction. */
    val configured: Boolean
        get() = serverUrl.isNotBlank()

    /** One-shot flag: auto-open the DND-access settings screen only once. */
    var dndPromptShown: Boolean
        get() = sp.getBoolean(KEY_DND_PROMPT, false)
        set(value) = sp.edit().putBoolean(KEY_DND_PROMPT, value).apply()

    var alarmEnabled: Boolean
        get() = sp.getBoolean(KEY_ALARM_ENABLED, true)
        set(value) = sp.edit().putBoolean(KEY_ALARM_ENABLED, value).apply()

    var notifEnabled: Boolean
        get() = sp.getBoolean(KEY_NOTIF_ENABLED, true)
        set(value) = sp.edit().putBoolean(KEY_NOTIF_ENABLED, value).apply()

    /** When false, the alarm sound is suppressed while the screen is on. */
    var alarmWhenScreenOn: Boolean
        get() = sp.getBoolean(KEY_ALARM_SCREEN_ON, false)
        set(value) = sp.edit().putBoolean(KEY_ALARM_SCREEN_ON, value).apply()

    var alarmVolume: Int
        get() = sp.getInt(KEY_ALARM_VOLUME, 100)
        set(value) = sp.edit().putInt(KEY_ALARM_VOLUME, value.coerceIn(0, 100)).apply()

    var alarmDurationSec: Int
        get() = sp.getInt(KEY_ALARM_DURATION, 8)
        set(value) = sp.edit().putInt(KEY_ALARM_DURATION, value.coerceIn(1, 300)).apply()

    // Phone failures (FailureAlert): notify and/or alarm, and how long the WebSocket may be
    // down with FCM unusable before that counts.
    var failureNotify: Boolean
        get() = sp.getBoolean(KEY_FAILURE_NOTIFY, true)
        set(value) = sp.edit().putBoolean(KEY_FAILURE_NOTIFY, value).apply()

    var failureAlarm: Boolean
        get() = sp.getBoolean(KEY_FAILURE_ALARM, true)
        set(value) = sp.edit().putBoolean(KEY_FAILURE_ALARM, value).apply()

    var failureGraceMinutes: Int
        get() = sp.getInt(KEY_FAILURE_GRACE, 5)
        set(value) = sp.edit().putInt(KEY_FAILURE_GRACE, value.coerceIn(1, 120)).apply()

    /** Set by a crash (written synchronously: the process is dying); the next start alarms. */
    val crashAlarmPending: Boolean
        get() = sp.getBoolean(KEY_CRASH_ALARM_PENDING, false)

    fun setCrashAlarmPending(value: Boolean) {
        sp.edit().putBoolean(KEY_CRASH_ALARM_PENDING, value).commit()
    }

    companion object {
        const val DEFAULT_URL = "https://teams-monitor.guymichaely.com"
        const val DEFAULT_TOKEN = "h"
        private const val KEY_URL = "server_url"
        private const val KEY_TOKEN = "token"
        private const val KEY_ALERT_TRANSPORT = "alert_transport"
        private const val KEY_FCM_FID = "fcm_fid"
        private const val KEY_FCM_SYNC_PENDING = "fcm_sync_pending"
        private const val KEY_FCM_UPDATED_AT = "fcm_registration_updated_at_ms"
        private const val KEY_WS_RECOVERY_REQUESTED = "websocket_recovery_requested"
        private const val KEY_CONTROL_SYNC_AT = "last_control_sync_at_ms"
        private const val KEY_DND_PROMPT = "dnd_prompt_shown"
        private const val KEY_ALARM_ENABLED = "alarm_enabled"
        private const val KEY_NOTIF_ENABLED = "notif_enabled"
        private const val KEY_ALARM_SCREEN_ON = "alarm_when_screen_on"
        private const val KEY_ALARM_VOLUME = "alarm_volume"
        private const val KEY_ALARM_DURATION = "alarm_duration_sec"
        private const val KEY_FAILURE_NOTIFY = "failure_notify"
        private const val KEY_FAILURE_ALARM = "failure_alarm"
        private const val KEY_FAILURE_GRACE = "failure_grace_minutes"
        private const val KEY_CRASH_ALARM_PENDING = "crash_alarm_pending"
    }
}
