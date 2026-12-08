package com.guymichaely.teamsmonitor

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test
import java.time.Instant

class EventFeedTest {
    private fun line(name: String, details: String = "") =
        "2026-11-28T10:00:00Z | $name" + if (details.isEmpty()) "" else " | $details"

    @Test fun alertShowsAuthorAndChat() {
        val entry = EventFeed.parse(line("alert_dispatch", "alertId=a1 titleLength=12 notifEnabled=true title=Dana · Q3 planning"))!!
        assertEquals(Instant.parse("2026-11-28T10:00:00Z"), entry.at)
        assertEquals(EventFeed.Kind.ALERT, entry.kind)
        assertEquals("Alert: Dana · Q3 planning", entry.text)
        assertEquals("Alert", EventFeed.parse(line("alert_dispatch", "alertId=a1 titleLength=12"))!!.text)
    }

    @Test fun theAgentsNotificationsReadAsNotifications() {
        assertEquals("Notification: Agent: Lunch moved",
            EventFeed.parse(line("alert_dispatch", "alertId=a2 alarmRequested=false alarmWillPlay=false title=Agent: Lunch moved"))!!.text)
        assertEquals("Alert: Agent: Prod down",
            EventFeed.parse(line("alert_dispatch", "alertId=a3 alarmRequested=true alarmWillPlay=true title=Agent: Prod down"))!!.text)
    }

    @Test fun aSilentRingerIsShownWhenNoAlarmPlays() {
        assertEquals("Notification: Agent: Lunch moved (phone on silent: no sound)",
            EventFeed.parse(line("alert_dispatch", "alertId=a4 alarmRequested=false alarmWillPlay=false ringer=silent title=Agent: Lunch moved"))!!.text)
        assertEquals("Alert: Agent: Prod down",
            EventFeed.parse(line("alert_dispatch", "alertId=a5 alarmRequested=true alarmWillPlay=true ringer=silent title=Agent: Prod down"))!!.text)
        assertEquals("Notification: Agent: Lunch moved",
            EventFeed.parse(line("alert_dispatch", "alertId=a6 alarmRequested=false alarmWillPlay=false ringer=normal title=Agent: Lunch moved"))!!.text)
    }

    @Test fun alarmsByOwner() {
        assertEquals("Alarm played", EventFeed.parse(line("alarm_started", "owner=alert alertId=a1 volume=1.0"))!!.text)
        assertEquals("Failure alarm played", EventFeed.parse(line("alarm_started", "owner=failure alertId= volume=1.0"))!!.text)
        assertEquals("Test alarm played", EventFeed.parse(line("alarm_started", "owner=test alertId="))!!.text)
        assertNull(EventFeed.parse(line("alarm_started", "owner=preview alertId=")))
        assertNull(EventFeed.parse(line("alarm_stopped", "owner=preview alertId= reason=timeout")))
        assertEquals("Alarm stopped: the screen turned on", EventFeed.parse(line("alarm_stopped", "owner=alert alertId=a1 reason=screen_on"))!!.text)
        assertEquals("No alarm: the screen was on", EventFeed.parse(line("alarm_suppressed", "alertId=a1 reason=screen_on_rule"))!!.text)
    }

    @Test fun failuresKeepTheirMessage() {
        val entry = EventFeed.parse(line("failure", "kind=pc_monitor_down message=The Teams monitor is not running (for 5 min). No alerts are being sent."))!!
        assertEquals(EventFeed.Kind.FAILURE, entry.kind)
        assertEquals("The Teams monitor is not running (for 5 min). No alerts are being sent.", entry.text)
    }

    @Test fun otherLinesAreLeftOut() {
        assertNull(EventFeed.parse(line("control_synced", "primary=fcm")))
        assertNull(EventFeed.parse(line("notification_posted", "id=101 alertId=a1")))
        assertNull(EventFeed.parse("not a log line"))
        assertNull(EventFeed.parse("yesterday | alert_dispatch | title=x"))
    }
}
