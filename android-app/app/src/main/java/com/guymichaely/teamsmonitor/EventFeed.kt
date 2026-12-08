package com.guymichaely.teamsmonitor

import java.time.Instant

/**
 * The main screen's Events list, read from the diagnostics log (user request, November 28,
 * 2026): alerts, alarms and failures in plain words. Every other log line is left out.
 */
object EventFeed {
    enum class Kind { ALERT, ALARM, FAILURE, INFO }
    data class Entry(val at: Instant, val kind: Kind, val text: String)

    /** Alarm owners whose playback isn't an event: the volume preview in Settings. */
    const val OWNER_PREVIEW = "preview"
    const val OWNER_TEST = "test"

    fun parse(line: String): Entry? {
        val parts = line.split(" | ", limit = 3)
        if (parts.size < 2) return null
        val at = runCatching { Instant.parse(parts[0]) }.getOrNull() ?: return null
        val details = parts.getOrElse(2) { "" }
        fun field(name: String): String? = Regex("(?:^| )$name=(\\S+)").find(details)?.groupValues?.get(1)
        fun entry(kind: Kind, text: String) = Entry(at, kind, text)
        return when (parts[1]) {
            "alert_dispatch" -> {
                // The agent's notification-only alerts read "Notification".
                val word = if (field("alarmRequested") == "false") "Notification" else "Alert"
                // A notification without the alarm makes no sound while the ringer is off.
                val quiet = when (field("ringer")) {
                    "silent" -> if (field("alarmWillPlay") == "true") "" else " (phone on silent: no sound)"
                    "vibrate" -> if (field("alarmWillPlay") == "true") "" else " (phone on vibrate: no sound)"
                    else -> ""
                }
                entry(Kind.ALERT, details.substringAfter(" title=", "").let { if (it.isBlank()) word else "$word: $it" } + quiet)
            }
            "notification_suppressed" -> entry(Kind.ALERT, "No notification: " + when (val reason = field("reason")) {
                "app_setting" -> "notifications are off in TM"
                "permission" -> "TM may not post notifications"
                "os_disabled" -> "Android blocks TM's notifications"
                "channel_disabled" -> "the Alerts channel is off"
                else -> reason ?: "unknown reason"
            })
            "alarm_started" -> when (field("owner")) {
                OWNER_PREVIEW -> null
                OWNER_TEST -> entry(Kind.ALARM, "Test alarm played")
                FailureAlert.OWNER -> entry(Kind.ALARM, "Failure alarm played")
                else -> entry(Kind.ALARM, "Alarm played")
            }
            "alarm_stopped" -> if (field("owner") == OWNER_PREVIEW) null else entry(Kind.ALARM, "Alarm stopped: " + when (val reason = field("reason")) {
                "timeout" -> "its duration ended"
                "screen_on" -> "the screen turned on"
                "app_resume" -> "TM was opened"
                "volume_changed" -> "a volume button"
                "test_button" -> "Stop alarm pressed"
                "replaced" -> "a newer alarm"
                else -> reason ?: "unknown reason"
            })
            "alarm_suppressed" -> entry(Kind.ALARM, "No alarm: " + when (val reason = field("reason")) {
                "app_setting" -> "the alarm is off"
                "screen_on_rule" -> "the screen was on"
                else -> if (reason?.startsWith("active_higher_priority_owner") == true) "an alert alarm was playing" else reason ?: "unknown reason"
            })
            "failure" -> entry(Kind.FAILURE, details.substringAfter("message=", "Failure"))
            "pc_recovered" -> entry(Kind.INFO, details.substringAfter("message=", "The PC reports the monitor is running again."))
            else -> null
        }
    }
}
