package com.guymichaely.teamsmonitor

import android.app.Activity
import android.content.ComponentName
import android.content.Context
import android.content.pm.PackageManager
import android.os.Process
import androidx.work.WorkManager

/**
 * Kill and Start (user decision, November 28, 2026): only one of TM and TM MVP should
 * be active, without Android's Force stop or any protocol change.
 *
 * Kill switches off the FCM receiver, cancels all background work, stops the WebSocket
 * service and ends the process, so nothing can wake the app. The receiver's state, which
 * Android keeps, is the killed state: there is no setting of our own. Opening a killed
 * app does not sync (so it does not take FCM from the other app); Start switches the
 * receiver back on and syncs, which posts this app's FID to the PC.
 */
object RunControl {
    // Firebase's own receiver (merged from firebase-messaging); Google Play services
    // starts the process through it when an FCM message arrives.
    private const val FIREBASE_RECEIVER = "com.google.firebase.iid.FirebaseInstanceIdReceiver"

    fun isKilled(context: Context): Boolean =
        context.packageManager.getComponentEnabledSetting(ComponentName(context, FIREBASE_RECEIVER)) ==
            PackageManager.COMPONENT_ENABLED_STATE_DISABLED

    fun kill(activity: Activity) {
        val app = activity.applicationContext
        AppLog.event(app, "app_killed")
        AlertNotifier.stopAlarm("killed")
        WorkManager.getInstance(app).cancelAllWork()
        AlertService.stop(app, "killed")
        setFcmReceiver(app, PackageManager.COMPONENT_ENABLED_STATE_DISABLED)
        activity.finishAndRemoveTask()
        // Ends any request still in flight, which could otherwise restart the service.
        Process.killProcess(Process.myPid())
    }

    fun start(context: Context) {
        val app = context.applicationContext
        setFcmReceiver(app, PackageManager.COMPONENT_ENABLED_STATE_DEFAULT)
        AppLog.event(app, "app_started")
        NotificationTransport.sync(app)
        if (Prefs(app).fcmSyncPending) FcmRegistration.syncStoredAsync(app)
    }

    private fun setFcmReceiver(context: Context, state: Int) {
        for (name in listOf(FIREBASE_RECEIVER, FcmMessagingService::class.java.name)) {
            runCatching {
                context.packageManager.setComponentEnabledSetting(ComponentName(context, name), state, PackageManager.DONT_KILL_APP)
            }.onFailure {
                AppLog.event(context, "fcm_receiver_toggle_failed", "component=$name error=${it.javaClass.simpleName}:${it.message ?: ""}")
            }
        }
    }
}
