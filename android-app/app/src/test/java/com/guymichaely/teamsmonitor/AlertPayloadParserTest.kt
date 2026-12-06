package com.guymichaely.teamsmonitor

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class AlertPayloadParserTest {
    @Test
    fun parsesSupportedTeamsAlertFromFcmMap() {
        val payload = AlertPayloadParser.fromFcm(
            mapOf("kind" to "alert", "chat" to "Ops", "author" to "Ada", "text" to "Check this", "time" to "now")
        )
        assertEquals(AlertPayload("Ada · Ops", "Check this", "now"), payload)
    }

    @Test
    fun parsesSupportedTeamsAlertFromWebSocketObject() {
        val payload = AlertPayloadParser.fromWebSocket(
            JSONObject("""{"kind":"alert","chat":"Ops","author":"Ada","text":"Check this","time":"now"}""")
        )
        assertEquals(AlertPayload("Ada · Ops", "Check this", "now"), payload)
    }

    @Test
    fun parsesNotificationAndPreservesMultilineBodyWithOptionalTime() {
        val body = "First line\nSecond line"
        val fcm = AlertPayloadParser.fromFcm(
            mapOf("kind" to "notification", "title" to "Build", "body" to body, "time" to "now")
        )
        val websocket = AlertPayloadParser.fromWebSocket(
            JSONObject().put("kind", "notification").put("title", "Build").put("body", body).put("time", "now")
        )
        val withoutTime = AlertPayloadParser.fromWebSocket(
            JSONObject().put("kind", "notification").put("title", "Build").put("body", body)
        )
        assertEquals(AlertPayload("Build", body, "now"), fcm)
        assertEquals(fcm, websocket)
        assertEquals(AlertPayload("Build", body, ""), withoutTime)
    }

    @Test
    fun rejectsMalformedNotificationWithoutTeamsAlertFallback() {
        assertNull(AlertPayloadParser.fromFcm(mapOf(
            "kind" to "notification", "chat" to "Ops", "author" to "Ada", "text" to "Teams text"
        )))
        assertNull(AlertPayloadParser.fromFcm(mapOf("kind" to "notification", "title" to "Build")))
        assertEquals(AlertPayload("Build", "Ready", ""), AlertPayloadParser.fromFcm(
            mapOf("kind" to "notification", "title" to "Build", "body" to "Ready")
        ))
        assertNull(AlertPayloadParser.fromWebSocket(
            JSONObject().put("kind", "notification").put("title", "Build").put("body", 42)
        ))
        assertNull(AlertPayloadParser.fromWebSocket(
            JSONObject().put("kind", "notification").put("title", "Build").put("body", "Ready").put("time", 42)
        ))
        assertEquals(AlertPayload("Build", "Ready", ""), AlertPayloadParser.fromWebSocket(
            JSONObject().put("kind", "notification").put("title", "Build").put("body", "Ready").put("time", JSONObject.NULL)
        ))
    }

    @Test
    fun parsesTheAgentsAlertWithItsMessagesAndChoiceOfAlarm() {
        val messages = """[{"author":"Dana Cohen","chat":"Ops","text":"Prod is down"},{"author":"Alex","chat":"Alex","text":"call me"}]"""
        val fcm = AlertPayloadParser.fromFcm(mapOf(
            "kind" to "alert", "source" to "agent", "chat" to "Prod down", "author" to "Agent", "text" to "fallback",
            "title" to "Prod down", "summary" to "Dana says production is down", "alarm" to "false", "messages" to messages, "time" to "now"
        ))
        assertEquals(AlertPayload("Agent: Prod down", "Dana says production is down\nDana Cohen in Ops: Prod is down\nAlex: call me", "now", alarm = false), fcm)
        val websocket = AlertPayloadParser.fromWebSocket(JSONObject()
            .put("kind", "alert").put("source", "agent").put("title", "Prod down").put("summary", "Dana says production is down")
            .put("alarm", "true").put("messages", "[]").put("tags", "dry run").put("time", "now"))
        assertEquals(AlertPayload("Agent: Prod down · dry run", "Dana says production is down", "now", alarm = true), websocket)
    }

    @Test
    fun tagsAPolicyAlertTheAgentCouldNotHandle() {
        val payload = AlertPayloadParser.fromFcm(mapOf("kind" to "alert", "chat" to "Ops", "author" to "Ada", "text" to "Check this", "tags" to "agent failed"))
        assertEquals(AlertPayload("Ada · Ops · agent failed", "Check this", "", alarm = true), payload)
    }

    @Test
    fun describesThePcMode() {
        assertEquals("", NotificationTransport.modeText(null))
        assertEquals("Policies", NotificationTransport.modeText(JSONObject().put("mode", "policies")))
        assertEquals("Agent · Confirm with user · dry run", NotificationTransport.modeText(
            JSONObject().put("mode", "agent").put("permissionSet", "Confirm with user").put("dryRun", true)))
    }

    @Test
    fun rejectsMalformedTeamsAlertAndUnknownKinds() {
        assertNull(AlertPayloadParser.fromFcm(mapOf("kind" to "alert", "chat" to "Ops", "text" to "x")))
        assertNull(AlertPayloadParser.fromWebSocket(JSONObject().put("kind", "unexpected")))
        assertNull(AlertPayloadParser.fromFcm(mapOf("chat" to "Ops", "author" to "Ada", "text" to "x")))
        assertNull(AlertPayloadParser.fromFcm(mapOf("kind" to "", "chat" to "Ops", "author" to "Ada", "text" to "x")))
    }

    @Test
    fun rejectsEmptyAndOversizedNotificationFieldsUsingUtf8Bytes() {
        assertNull(AlertPayloadParser.fromFcm(mapOf("kind" to "notification", "title" to " ", "body" to "Ready")))
        assertNull(AlertPayloadParser.fromFcm(mapOf("kind" to "notification", "title" to "Build", "body" to "\n\t")))
        assertNull(AlertPayloadParser.fromFcm(mapOf("kind" to "notification", "title" to "é".repeat(129), "body" to "x")))
        assertNull(AlertPayloadParser.fromFcm(mapOf("kind" to "notification", "title" to "Build", "body" to "é".repeat(1501))))
        assertEquals(AlertPayload("通知", "準備完了", ""), AlertPayloadParser.fromFcm(
            mapOf("kind" to "notification", "title" to "通知", "body" to "準備完了")
        ))
        val ellipsisBody = "…".repeat(1000)
        assertEquals(AlertPayload("Build", ellipsisBody, ""), AlertPayloadParser.fromFcm(
            mapOf("kind" to "notification", "title" to "Build", "body" to ellipsisBody)
        ))
    }
}
