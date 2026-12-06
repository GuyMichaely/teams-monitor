package com.guymichaely.teamsmonitor

import android.app.Notification
import android.app.PendingIntent
import android.app.Service
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.json.JSONObject
import java.net.URLEncoder
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledExecutorService
import java.util.concurrent.TimeUnit

/** Holds the alert-hub WebSocket open; reconnects with exponential backoff. */
class AlertService : Service() {

    private lateinit var prefs: Prefs
    private val client = OkHttpClient.Builder()
        .pingInterval(30, TimeUnit.SECONDS)
        .build()
    private lateinit var executor: ScheduledExecutorService
    @Volatile private var webSocket: WebSocket? = null
    private var retries = 0
    @Volatile private var stopped = false
    // A WebSocket down past the grace period counts as a failure only when FCM can't
    // deliver either; reported once per outage (it is cleared on connect).
    @Volatile private var disconnectedSinceMs: Long? = System.currentTimeMillis()
    @Volatile private var noPathReported = false

    override fun onCreate() {
        super.onCreate()
        prefs = Prefs(this)
        executor = Executors.newSingleThreadScheduledExecutor()
        AlertNotifier.createChannels(this)
        AppLog.event(
            this,
            "service_create",
            "server=${prefs.serverUrl.ifBlank { "(not set)" }} tokenConfigured=${prefs.token.isNotBlank()} network=${AppLog.networkSummary(this)}"
        )
        ServiceCompat.startForeground(
            this,
            AlertNotifier.SERVICE_NOTIFICATION_ID,
            buildNotification(),
            if (Build.VERSION.SDK_INT >= 29) ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC else 0
        )
        ContextCompat.registerReceiver(
            this, screenOnReceiver, IntentFilter(Intent.ACTION_SCREEN_ON),
            ContextCompat.RECEIVER_NOT_EXPORTED
        )
        executor.scheduleAtFixedRate(
            {
                AppLog.event(
                    this,
                    "service_heartbeat",
                    "connection=${AlertState.connection} network=${AppLog.networkSummary(this)}"
                )
            },
            HEARTBEAT_MINUTES,
            HEARTBEAT_MINUTES,
            TimeUnit.MINUTES
        )
        executor.scheduleAtFixedRate({ checkDeliveryPath() }, 1, 1, TimeUnit.MINUTES)
        connect()
    }

    private fun checkDeliveryPath() {
        val since = disconnectedSinceMs ?: return
        if (noPathReported || System.currentTimeMillis() - since < prefs.failureGraceMinutes * 60_000L) return
        val fcmUsable = com.google.firebase.FirebaseApp.getApps(this).isNotEmpty() &&
            prefs.fcmFid.isNotBlank() && !prefs.fcmSyncPending && prefs.fcmRegistrationStatus != "suspect"
        if (fcmUsable) return
        noPathReported = true
        FailureAlert.report(this, FailureAlert.NO_DELIVERY_PATH, getString(R.string.failure_no_delivery_path, prefs.failureGraceMinutes))
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        AppLog.event(
            this,
            "service_start_command",
            "action=${intent?.action ?: "(none)"} startId=$startId flags=$flags"
        )
        if (intent?.action == ACTION_RECONNECT) {
            retries = 0
            AppLog.event(this, "ws_manual_reconnect")
            // clear the field first so the cancelled socket's failure callback is ignored
            val old = webSocket
            webSocket = null
            old?.cancel()
            connect()
        }
        return START_STICKY
    }

    override fun onTaskRemoved(rootIntent: Intent?) {
        AppLog.event(this, "service_task_removed")
        super.onTaskRemoved(rootIntent)
    }

    override fun onDestroy() {
        AppLog.event(this, "service_destroy")
        stopped = true
        AlertState.onConnection(this, AlertState.Connection.DISCONNECTED)
        unregisterReceiver(screenOnReceiver)
        webSocket?.cancel()
        executor.shutdownNow()
        client.dispatcher.executorService.shutdown()
        super.onDestroy()
    }

    override fun onBind(intent: Intent?): IBinder? = null

    private fun connect() {
        if (stopped) {
            AppLog.event(this, "ws_connect_skipped", "reason=service_stopped")
            return
        }
        if (webSocket != null) {
            AppLog.event(this, "ws_connect_skipped", "reason=socket_exists")
            return
        }
        if (prefs.serverUrl.isBlank()) {
            AppLog.event(this, "ws_connect_skipped", "reason=server_not_configured")
            return
        }
        AlertState.onConnection(this, if (retries > 0) AlertState.Connection.RECONNECTING else AlertState.Connection.CONNECTING)
        AppLog.event(
            this,
            "ws_connecting",
            "server=${prefs.serverUrl} tokenConfigured=${prefs.token.isNotBlank()} network=${AppLog.networkSummary(this)}"
        )
        val req = Request.Builder().url(wsUrl()).build()
        webSocket = client.newWebSocket(req, listener)
    }

    private fun wsUrl(): String {
        val base = prefs.serverUrl.trimEnd('/')
        val wsBase = when {
            base.startsWith("https://") -> "wss://" + base.removePrefix("https://")
            base.startsWith("http://") -> "ws://" + base.removePrefix("http://")
            else -> "ws://$base"
        }
        var url = "$wsBase/ws/alerts"
        if (prefs.token.isNotEmpty()) {
            url += "?access_token=" + URLEncoder.encode(prefs.token, "UTF-8")
        }
        return url
    }

    private fun scheduleReconnect() {
        if (stopped) return
        val delay = minOf(1L shl retries.coerceAtMost(6), MAX_BACKOFF_S)
        retries++
        AlertState.onConnection(this, AlertState.Connection.RECONNECTING)
        AppLog.event(this, "ws_reconnect_scheduled", "delaySeconds=$delay attempt=$retries")
        executor.schedule({ connect() }, delay, TimeUnit.SECONDS)
    }

    private fun buildNotification(): Notification {
        val tap = PendingIntent.getActivity(
            this, 0,
            Intent(this, MainActivity::class.java),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
        return NotificationCompat.Builder(this, AlertNotifier.CHANNEL_SERVICE)
            .setSmallIcon(R.drawable.ic_launcher)
            .setContentTitle(getString(R.string.app_name))
            .setContentText("Listening for alerts")
            .setOngoing(true)
            .setContentIntent(tap)
            .build()
    }

    private val screenOnReceiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context?, intent: Intent?) {
            AppLog.event(this@AlertService, "screen_on")
            AlertNotifier.stopAlarm("screen_on")
        }
    }

    private val listener = object : WebSocketListener() {
        override fun onOpen(webSocket: WebSocket, response: Response) {
            retries = 0
            disconnectedSinceMs = null
            noPathReported = false
            AlertState.onConnection(this@AlertService, AlertState.Connection.CONNECTED)
            AppLog.event(
                this@AlertService,
                "ws_connected",
                "http=${response.code} protocol=${response.protocol}"
            )
            // Recheck the authoritative policy after reconnects so a missed
            // config-change control message cannot leave an obsolete socket up.
            NotificationTransport.sync(this@AlertService)
        }

        override fun onMessage(webSocket: WebSocket, text: String) {
            val msg = try {
                JSONObject(text)
            } catch (e: Exception) {
                AppLog.event(
                    this@AlertService,
                    "ws_message_invalid_json",
                    "error=${e.javaClass.simpleName}:${e.message ?: ""} length=${text.length}"
                )
                return
            }
            val kind = msg.optString("kind")
            if (kind == "control") {
                val actions = msg.optJSONArray("actions")?.let { array ->
                    buildList {
                        for (i in 0 until array.length()) add(array.optString(i))
                    }
                } ?: msg.optString("actions").split(',')
                AppLog.event(this@AlertService, "ws_control_received", "actions=${actions.joinToString("|")}")
                RecoveryControl.handleControlMessage(this@AlertService, actions)
                // The control actions describe immediate socket behavior, not fallback configuration.
                NotificationTransport.sync(this@AlertService)
                return
            }
            if (kind == "event") {
                FailureAlert.fromPc(this@AlertService, msg.optString("eventId"), msg.optString("event"), msg.optString("message"), "websocket")
                return
            }
            if (kind != "alert" && kind != "notification") {
                AppLog.event(this@AlertService, "ws_message_ignored", "kind=$kind length=${text.length}")
                return
            }

            val payload = AlertPayloadParser.fromWebSocket(msg)
            if (payload == null) {
                AppLog.event(this@AlertService, "ws_alert_invalid", "kind=$kind")
                return
            }

            val alertId = msg.optString("alertId")
            if (!AlertDeduper.shouldHandle(this@AlertService, alertId)) {
                AppLog.event(this@AlertService, "alert_duplicate_ignored", "transport=websocket alertId=$alertId")
                return
            }

            AppLog.event(
                this@AlertService,
                "alert_received",
                "alertId=$alertId transport=websocket titleLength=${payload.title.length} bodyLength=${payload.body.length} serverTime=${payload.time}"
            )
            AlertState.onAlert(this@AlertService, payload.title, payload.body, payload.time)
            AlertNotifier.alert(this@AlertService, payload.title, payload.body, alertId, payload.alarm)
        }

        /** The current socket died: forget it, then schedule a reconnect. */
        private fun onSocketDead(ws: WebSocket) {
            // ignore callbacks from sockets we already replaced (cancel on reconnect)
            if (ws !== this@AlertService.webSocket) return
            this@AlertService.webSocket = null
            if (disconnectedSinceMs == null) disconnectedSinceMs = System.currentTimeMillis()
            AlertState.onConnection(this@AlertService, AlertState.Connection.DISCONNECTED)
            scheduleReconnect()
        }

        override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
            AppLog.event(this@AlertService, "ws_closing", "code=$code reason=$reason")
            webSocket.close(1000, null)
            onSocketDead(webSocket)
        }

        override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
            AppLog.event(this@AlertService, "ws_closed", "code=$code reason=$reason")
            onSocketDead(webSocket)
        }

        override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
            AppLog.event(
                this@AlertService,
                "ws_failure",
                "error=${t.javaClass.simpleName}:${t.message ?: ""} http=${response?.code ?: "none"} network=${AppLog.networkSummary(this@AlertService)}"
            )
            onSocketDead(webSocket)
        }
    }

    companion object {
        private const val MAX_BACKOFF_S = 60L
        private const val HEARTBEAT_MINUTES = 15L
        private const val ACTION_RECONNECT = "com.guymichaely.teamsmonitor.RECONNECT"

        fun start(context: Context, reason: String = "requested"): Boolean {
            AppLog.event(context, "service_start_requested", "reason=$reason")
            return try {
                val i = Intent(context, AlertService::class.java)
                ContextCompat.startForegroundService(context, i)
                true
            } catch (e: Exception) {
                // Background FGS starts are restricted on modern Android. FCM/FID
                // repair and control synchronization continue without depending on WS.
                AppLog.event(
                    context,
                    "service_start_failed",
                    "reason=$reason error=${e.javaClass.simpleName}:${e.message ?: ""}"
                )
                false
            }
        }

        fun stop(context: Context, reason: String = "not_wanted") {
            AppLog.event(context, "service_stop_requested", "reason=$reason")
            context.stopService(Intent(context, AlertService::class.java))
            AlertState.onConnection(context, AlertState.Connection.DISCONNECTED)
        }

        /** Drop the current socket and reconnect immediately (settings changed). */
        fun reconnect(context: Context) {
            AppLog.event(context, "service_reconnect_requested")
            val i = Intent(context, AlertService::class.java).setAction(ACTION_RECONNECT)
            try {
                ContextCompat.startForegroundService(context, i)
            } catch (e: Exception) {
                AppLog.event(context, "service_reconnect_failed", "error=${e.javaClass.simpleName}:${e.message ?: ""}")
            }
        }
    }
}
