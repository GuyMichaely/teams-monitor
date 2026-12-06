package com.guymichaely.teamsmonitor

import android.content.Context
import okhttp3.Call
import okhttp3.Callback
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import org.json.JSONObject
import java.io.IOException
import java.time.Instant

/**
 * The sync: POST /api/control/sync tells the PC this app's FID (so FCM alerts come here)
 * and applies the PC's delivery settings. It runs on opening the app, on Start, on a
 * connection change, when the WebSocket connects, and on the PC's sync_policy push.
 * The 15-minute background sync was dropped (user decision, November 28, 2026).
 */
object NotificationTransport {
    private val client = OkHttpClient()
    private val jsonType = "application/json".toMediaType()

    fun sync(context: Context) {
        val app = context.applicationContext
        val prefs = Prefs(app)
        if (prefs.serverUrl.isBlank()) {
            RecoveryControl.applyWebSocketPolicy(app)
            return
        }
        client.newCall(request(prefs)).enqueue(object : Callback {
            override fun onFailure(call: Call, e: IOException) {
                AppLog.event(app, "control_sync_failed", "error=${e.javaClass.simpleName}:${e.message ?: ""}")
                RecoveryControl.applyWebSocketPolicy(app)
            }

            override fun onResponse(call: Call, response: Response) {
                response.use {
                    val body = if (it.isSuccessful) runCatching { JSONObject(it.body?.string().orEmpty()) }.getOrNull() else null
                    if (body == null) {
                        AppLog.event(app, "control_sync_failed", if (it.isSuccessful) "reason=invalid_json" else "http=${it.code}")
                        RecoveryControl.applyWebSocketPolicy(app)
                        return
                    }
                    applyControlResponse(app, body)
                }
            }
        })
    }

    private fun request(prefs: Prefs): Request {
        val body = JSONObject()
            .put("at", Instant.now().toString())
            .put("fid", prefs.fcmFid)
            .put(
                "registrationUpdatedAt",
                if (prefs.fcmRegistrationUpdatedAtMs > 0)
                    Instant.ofEpochMilli(prefs.fcmRegistrationUpdatedAtMs).toString()
                else JSONObject.NULL
            )
            .put("websocketState", AlertState.connection.name.lowercase())
        return Request.Builder()
            .url(prefs.serverUrl.trimEnd('/') + "/api/control/sync")
            .post(body.toString().toRequestBody(jsonType))
            .apply { if (prefs.token.isNotBlank()) header("Authorization", "Bearer ${prefs.token}") }
            .build()
    }

    /** "Agent · Confirm with user · dry run" or "Policies"; blank when the PC sends no mode. */
    fun modeText(agent: JSONObject?): String {
        if (agent == null) return ""
        return if (agent.optString("mode") == "agent") {
            listOfNotNull("Agent", agent.optString("permissionSet").takeIf { it.isNotBlank() }, if (agent.optBoolean("dryRun")) "dry run" else null).joinToString(" · ")
        } else "Policies"
    }

    private fun applyControlResponse(context: Context, state: JSONObject) {
        val prefs = Prefs(context)
        val primary = state.optString("primaryTransport", prefs.alertTransport)
        val websocketWanted = if (state.has("websocketWanted")) state.optBoolean("websocketWanted") else primary == "websocket"
        val fcmStatus = state.optJSONObject("fcm")?.let {
            if (it.has("registrationStatus")) it.optString("registrationStatus") else null
        }
        RecoveryControl.applyServerState(
            context,
            primaryTransport = primary,
            websocketWanted = websocketWanted,
            fcmRegistrationStatus = fcmStatus,
            fallbackTransport = if (!state.has("fallbackTransport")) null
                else if (state.isNull("fallbackTransport")) "none"
                else state.optString("fallbackTransport")
        )
        // The main screen shows the PC's mode, read only (round 4). Prod's PC doesn't send it.
        prefs.pcMode = modeText(state.optJSONObject("agent"))
        AlertState.changed(context)
        // Apply after policy, which clears observations superseded by control pushes.
        prefs.deliveryStatusSnapshot = JSONObject()
            .put("primary", primary)
            .put("delivery", state.optJSONObject("delivery") ?: JSONObject())
            .put("at", System.currentTimeMillis())
            .toString()
        AppLog.event(
            context,
            "control_synced",
            "primary=$primary websocketWanted=$websocketWanted fcmRegistration=${fcmStatus ?: "unknown"}"
        )
    }
}
