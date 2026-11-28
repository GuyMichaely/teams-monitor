package com.guymichaely.teamsmonitor

import android.content.Context
import androidx.work.WorkManager

/**
 * Kill and Start (user decision, November 28, 2026): only one of TM and TM MVP should
 * be active, and switching must not need Android's Force stop or any protocol change.
 * Kill stops this app's background work and keeps it stopped until Start, so opening
 * a killed app just to look at it does not take FCM away from the other app.
 */
object RunControl {

    fun isStopped(context: Context): Boolean = Prefs(context).stopped

    fun kill(context: Context) {
        val app = context.applicationContext
        Prefs(app).stopped = true
        AppLog.event(app, "app_killed")
        AlertNotifier.stopAlarm("killed")
        WorkManager.getInstance(app).cancelAllWork()
        AlertService.stop(app, "killed")
    }

    /** Start: make this app the active one again; the sync posts its FID to the PC. */
    fun start(context: Context) {
        val app = context.applicationContext
        val prefs = Prefs(app)
        prefs.stopped = false
        AppLog.event(app, "app_started")
        NotificationTransport.sync(app)
        if (prefs.fcmSyncPending) FcmRegistration.syncStoredAsync(app)
    }
}
