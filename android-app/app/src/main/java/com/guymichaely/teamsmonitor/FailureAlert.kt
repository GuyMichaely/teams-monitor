package com.guymichaely.teamsmonitor

import android.content.Context

/**
 * Failures that mean this phone may no longer get alerts (user decision, November 28,
 * 2026): the alarm can't play, a crash, FCM registration failing, no working delivery
 * path, and the PC's "monitor down" event. Each one is logged for the Events list and
 * notifies and/or alarms per Settings, every time it happens. The failure alarm has its
 * own switch; it uses the alert volume and duration and never replaces a Teams alert.
 */
object FailureAlert {
    const val ALARM_FAILED = "alarm_failed"
    const val CRASH = "crash"
    const val FCM_REGISTRATION = "fcm_registration_failed"
    const val NO_DELIVERY_PATH = "no_delivery_path"
    const val PC_MONITOR_DOWN = "pc_monitor_down"
    const val OWNER = "failure"

    fun report(context: Context, kind: String, message: String, alarm: Boolean = true) {
        val app = context.applicationContext
        val prefs = Prefs(app)
        AppLog.event(app, "failure", "kind=$kind message=${message.replace('\n', ' ')}")
        if (prefs.failureNotify) AlertNotifier.show(app, app.getString(R.string.failure_title), message, kind)
        if (alarm && prefs.failureAlarm) playAlarm(app, prefs)
        AlertState.changed(app)
    }

    /** From the uncaught-exception handler: notify now, alarm on the next start. */
    fun onCrash(context: Context) {
        val app = context.applicationContext
        val prefs = Prefs(app)
        AppLog.event(app, "failure", "kind=$CRASH message=${app.getString(R.string.failure_crash)}")
        if (prefs.failureNotify) AlertNotifier.show(app, app.getString(R.string.failure_title), app.getString(R.string.failure_crash), CRASH)
        if (prefs.failureAlarm) prefs.setCrashAlarmPending(true)
    }

    /** At process start (TmApp): the alarm a crash could not play while dying. */
    fun alarmAfterCrash(context: Context) {
        val app = context.applicationContext
        val prefs = Prefs(app)
        if (!prefs.crashAlarmPending) return
        prefs.setCrashAlarmPending(false)
        Thread({ playAlarm(app, prefs) }, "crash-alarm").start()
    }

    /** A PC-side event (kind "event"), the same eventId over FCM and WebSocket. */
    fun fromPc(context: Context, eventId: String, event: String, message: String, transport: String) {
        val app = context.applicationContext
        if (!AlertDeduper.shouldHandle(app, eventId)) {
            AppLog.event(app, "pc_event_duplicate_ignored", "transport=$transport eventId=$eventId")
            return
        }
        when (event) {
            "monitor_down" -> report(app, PC_MONITOR_DOWN, message.ifBlank { app.getString(R.string.failure_monitor_down) })
            "monitor_recovered" -> {
                AppLog.event(app, "pc_recovered", "message=${message.replace('\n', ' ')}")
                AlertState.changed(app)
            }
            else -> AppLog.event(app, "pc_event_ignored", "transport=$transport event=$event")
        }
    }

    private fun playAlarm(context: Context, prefs: Prefs) {
        runCatching {
            AlertNotifier.playAlarm(context, prefs.alarmVolume / 100f, prefs.alarmDurationSec * 1000L, owner = OWNER)
        }.onFailure {
            AppLog.event(context, "failure_alarm_failed", "error=${it.javaClass.simpleName}:${it.message ?: ""}")
        }
    }
}
