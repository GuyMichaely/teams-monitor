package com.guymichaely.teamsmonitor

import android.content.Context

object RecoveryControl {

    fun applyServerState(
        context: Context,
        primaryTransport: String,
        websocketWanted: Boolean,
        fcmRegistrationStatus: String? = null,
        workerEnabled: Boolean? = null,
        workerUrl: String? = null,
        fallbackTransport: String? = null
    ) {
        val app = context.applicationContext
        val prefs = Prefs(app)

        // A push can supersede a polled health snapshot (especially recovery).
        prefs.deliveryStatusSnapshot = ""

        if (primaryTransport == "fcm" || primaryTransport == "websocket") {
            prefs.alertTransport = primaryTransport
        }
        prefs.websocketRecoveryRequested = websocketWanted
        if (fallbackTransport != null) prefs.fallbackTransport = fallbackTransport
        if (fcmRegistrationStatus != null) prefs.fcmRegistrationStatus = fcmRegistrationStatus
        if (workerEnabled != null) prefs.controlWorkerEnabled = workerEnabled
        if (workerUrl != null) prefs.controlWorkerUrl = workerUrl
        prefs.lastControlSyncAtMs = System.currentTimeMillis()

        if (fcmRegistrationStatus == "suspect") {
            FcmRegistration.ensureRegistered(app, "server_registration_suspect")
        }

        applyWebSocketPolicy(app)
    }

    fun handleControlMessage(context: Context, actions: Collection<String>) {
        val app = context.applicationContext
        val prefs = Prefs(app)
        val normalized = actions.map { it.trim() }.filter { it.isNotEmpty() }.toSet()

        if ("ensure_fcm_registration" in normalized) {
            FcmRegistration.ensureRegistered(app, "control_push")
        }
        if ("set_primary_fcm" in normalized) {
            prefs.alertTransport = "fcm"
        }
        if ("set_primary_websocket" in normalized) {
            prefs.alertTransport = "websocket"
        }
        if ("start_ws" in normalized) {
            prefs.websocketRecoveryRequested = true
        }
        if ("stop_ws" in normalized) {
            prefs.websocketRecoveryRequested = false
        }
        applyWebSocketPolicy(app)
    }

    fun applyWebSocketPolicy(context: Context) {
        val prefs = Prefs(context)
        // A sync response or control push that was already in flight when Kill ran.
        if (prefs.stopped) {
            AlertService.stop(context, "stopped")
            return
        }
        val wanted = prefs.alertTransport == "websocket" || prefs.websocketRecoveryRequested
        if (wanted) {
            AlertService.start(context, if (prefs.alertTransport == "websocket") "primary" else "recovery")
        } else {
            AlertService.stop(context, "fcm_primary_healthy")
        }
    }
}
