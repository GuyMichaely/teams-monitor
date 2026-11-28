package com.guymichaely.teamsmonitor

import android.Manifest
import android.app.AlertDialog
import android.app.NotificationManager
import android.content.ActivityNotFoundException
import android.content.BroadcastReceiver
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.provider.Settings
import android.text.SpannableStringBuilder
import android.text.Spanned
import android.text.format.DateUtils
import android.text.format.Formatter
import android.text.style.ForegroundColorSpan
import android.view.Menu
import android.view.MenuItem
import android.view.View
import android.widget.Button
import android.widget.TextView
import android.widget.Toast
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import java.text.DateFormat
import java.time.Instant

/** Main screen: status, quick toggles, dashboard, test alarm, Kill/Start, diagnostics. */
class MainActivity : AppCompatActivity() {

    private lateinit var prefs: Prefs
    private var diagnosticsBusy = false
    private val settingsListener = android.content.SharedPreferences.OnSharedPreferenceChangeListener { _, _ ->
        refreshStatus()
        refreshToggles()
    }

    private val statusReceiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context?, intent: Intent?) = refreshStatus()
    }

    private val notifPermissionLauncher =
        registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
            AppLog.event(this, "notification_permission_result", "granted=$granted")
        }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_main)
        prefs = Prefs(this)
        AlertNotifier.createChannels(this)
        AppLog.event(this, "main_create", "network=${AppLog.networkSummary(this)} killed=${RunControl.isKilled(this)}")

        findViewById<TextView>(R.id.conn_status).setOnClickListener { showDeliveryDetails() }
        findViewById<View>(R.id.dnd_fix).setOnClickListener { openDndSettings() }

        findViewById<Button>(R.id.toggle_alarm_sound).setOnClickListener {
            prefs.alarmEnabled = !prefs.alarmEnabled
            AppLog.event(this, "setting_changed", "alarmEnabled=${prefs.alarmEnabled}")
        }
        findViewById<Button>(R.id.toggle_screen_on).setOnClickListener {
            prefs.alarmWhenScreenOn = !prefs.alarmWhenScreenOn
            AppLog.event(this, "setting_changed", "alarmWhenScreenOn=${prefs.alarmWhenScreenOn}")
        }
        findViewById<Button>(R.id.toggle_notifications).setOnClickListener {
            prefs.notifEnabled = !prefs.notifEnabled
            AppLog.event(this, "setting_changed", "notifEnabled=${prefs.notifEnabled}")
        }

        findViewById<Button>(R.id.btn_dashboard).setOnClickListener { openDashboard() }
        findViewById<Button>(R.id.btn_test_alarm).setOnClickListener {
            if (AlertNotifier.isAlarmPlaying()) {
                AlertNotifier.stopAlarm("test_button")
            } else {
                AppLog.event(this, "alarm_test_requested")
                runCatching {
                    AlertNotifier.playAlarm(this, prefs.alarmVolume / 100f, prefs.alarmDurationSec * 1000L)
                }.onFailure { Toast.makeText(this, R.string.alarm_failed, Toast.LENGTH_LONG).show() }
            }
            refreshTestButton()
        }
        findViewById<Button>(R.id.btn_kill).setOnClickListener { RunControl.kill(this) }
        findViewById<Button>(R.id.btn_start).setOnClickListener {
            RunControl.start(this)
            refreshRunState()
            refreshStatus()
        }

        findViewById<Button>(R.id.btn_copy_diagnostics).setOnClickListener { exportDiagnostics(share = false) }
        findViewById<Button>(R.id.btn_share_diagnostics).setOnClickListener { exportDiagnostics(share = true) }
        findViewById<Button>(R.id.btn_clear_diagnostics).setOnClickListener {
            AlertDialog.Builder(this)
                .setTitle(R.string.clear_diagnostics)
                .setMessage(R.string.clear_diagnostics_confirm)
                .setNegativeButton(android.R.string.cancel, null)
                .setPositiveButton(R.string.clear_diagnostics) { _, _ ->
                    AppLog.clear(this)
                    AppLog.event(this, "diagnostics_cleared")
                    refreshDiagnosticsSummary()
                }
                .show()
        }

        requestNotifPermission()
        if (!prefs.configured) startActivity(Intent(this, SettingsActivity::class.java))
    }

    override fun onCreateOptionsMenu(menu: Menu): Boolean {
        menuInflater.inflate(R.menu.main, menu)
        return true
    }

    override fun onOptionsItemSelected(item: MenuItem): Boolean {
        if (item.itemId != R.id.action_settings) return super.onOptionsItemSelected(item)
        startActivity(Intent(this, SettingsActivity::class.java))
        return true
    }

    override fun onResume() {
        super.onResume()
        AppLog.event(this, "main_resume", "network=${AppLog.networkSummary(this)}")
        AlertNotifier.stopAlarm("app_resume")
        AlertNotifier.onPlaybackChanged = { runOnUiThread { refreshTestButton() } }
        ContextCompat.registerReceiver(
            this, statusReceiver, IntentFilter(AlertState.ACTION_STATUS),
            ContextCompat.RECEIVER_NOT_EXPORTED
        )
        // A killed app stays killed until Start, so looking at it does not take FCM from the other app.
        if (!RunControl.isKilled(this)) NotificationTransport.sync(this)
        prefs.observe(settingsListener)
        refreshRunState()
        refreshStatus()
        refreshTestButton()
        refreshToggles()
        refreshDiagnosticsSummary()

        val granted = getSystemService(NotificationManager::class.java)?.isNotificationPolicyAccessGranted == true
        findViewById<View>(R.id.dnd_banner).visibility = if (granted) View.GONE else View.VISIBLE
        if (!granted && !prefs.dndPromptShown) {
            prefs.dndPromptShown = true
            openDndSettings()
        }
    }

    override fun onPause() {
        prefs.stopObserving(settingsListener)
        AlertNotifier.onPlaybackChanged = null
        unregisterReceiver(statusReceiver)
        super.onPause()
    }

    /** Chrome keeps its own dashboard sign-in; the token is never put in the URL (Chrome history). */
    private fun openDashboard() {
        if (prefs.serverUrl.isBlank()) {
            startActivity(Intent(this, SettingsActivity::class.java))
            return
        }
        val view = Intent(Intent.ACTION_VIEW, Uri.parse(prefs.serverUrl))
        try {
            startActivity(Intent(view).setPackage("com.android.chrome"))
        } catch (_: ActivityNotFoundException) {
            runCatching { startActivity(view) }
                .onFailure { Toast.makeText(this, R.string.no_browser, Toast.LENGTH_LONG).show() }
        }
    }

    private fun exportDiagnostics(share: Boolean) {
        if (diagnosticsBusy) return
        diagnosticsBusy = true
        setDiagnosticsButtonsEnabled(false)
        val app = applicationContext
        Thread({
            val result = runCatching {
                val report = if (share) AppLog.report(app, since = null, maxChars = null)
                    else AppLog.report(app, since = Instant.now().minusSeconds(24 * 3600L), maxChars = COPY_MAX_CHARS)
                report to if (share) DiagnosticsExport.shareIntent(app, report) else null
            }
            runOnUiThread {
                diagnosticsBusy = false
                if (isFinishing || isDestroyed) return@runOnUiThread
                setDiagnosticsButtonsEnabled(true)
                result.mapCatching { (report, intent) ->
                    if (intent != null) {
                        startActivity(Intent.createChooser(intent, getString(R.string.share_diagnostics)))
                    } else {
                        val clipboard = getSystemService(ClipboardManager::class.java) ?: error("Clipboard unavailable")
                        clipboard.setPrimaryClip(ClipData.newPlainText("TM diagnostics", report))
                        Toast.makeText(this, R.string.diagnostics_copied, Toast.LENGTH_SHORT).show()
                    }
                }.onFailure {
                    AppLog.event(app, "diagnostics_export_failed", "share=$share error=${it.javaClass.simpleName}:${it.message ?: ""}")
                    Toast.makeText(this, R.string.diagnostics_export_failed, Toast.LENGTH_LONG).show()
                }
            }
        }, "diagnostics-export").start()
    }

    private fun setDiagnosticsButtonsEnabled(enabled: Boolean) {
        findViewById<Button>(R.id.btn_copy_diagnostics).isEnabled = enabled
        findViewById<Button>(R.id.btn_share_diagnostics).isEnabled = enabled
        findViewById<Button>(R.id.btn_clear_diagnostics).isEnabled = enabled
    }

    private fun refreshDiagnosticsSummary() {
        val app = applicationContext
        Thread({
            val summary = runCatching { AppLog.summary(app) }.getOrNull()
            runOnUiThread {
                if (isFinishing || isDestroyed) return@runOnUiThread
                findViewById<TextView>(R.id.diagnostics_summary).text = if (summary == null) {
                    getString(R.string.diagnostics_summary_unavailable)
                } else {
                    val since = summary.oldest?.let {
                        DateUtils.formatDateTime(this, it.toEpochMilli(), DateUtils.FORMAT_SHOW_DATE or DateUtils.FORMAT_ABBREV_MONTH)
                    } ?: "-"
                    getString(
                        R.string.diagnostics_summary, summary.events, summary.days,
                        Formatter.formatShortFileSize(this, summary.bytes), since
                    )
                }
            }
        }, "diagnostics-summary").start()
    }

    private fun refreshRunState() {
        val killed = RunControl.isKilled(this)
        findViewById<View>(R.id.stopped_banner).visibility = if (killed) View.VISIBLE else View.GONE
        findViewById<View>(R.id.btn_kill).visibility = if (killed) View.GONE else View.VISIBLE
    }

    private fun refreshTestButton() {
        findViewById<Button>(R.id.btn_test_alarm).setText(
            if (AlertNotifier.isAlarmPlaying()) R.string.stop_alarm else R.string.test_alarm
        )
    }

    private fun refreshToggles() {
        styleToggle(R.id.toggle_alarm_sound, R.string.alarm_active, prefs.alarmEnabled)
        styleToggle(R.id.toggle_screen_on, R.string.alarm_screen_on, prefs.alarmWhenScreenOn)
        styleToggle(R.id.toggle_notifications, R.string.notif_enabled, prefs.notifEnabled)
    }

    private fun styleToggle(id: Int, label: Int, on: Boolean) {
        val b = findViewById<Button>(id)
        b.text = "${getString(label)}: ${getString(if (on) R.string.state_on else R.string.state_off)}"
        b.setBackgroundColor(if (on) COLOR_TOGGLE_ON else COLOR_TOGGLE_OFF)
        b.setTextColor(0xFFFFFFFF.toInt())
    }

    private fun refreshStatus() {
        val statusView = findViewById<TextView>(R.id.conn_status)
        if (RunControl.isKilled(this)) {
            statusView.text = getString(R.string.status_killed)
        } else {
            val conn = when (AlertState.connection) {
                AlertState.Connection.CONNECTED -> "connected"
                AlertState.Connection.CONNECTING -> "connecting"
                AlertState.Connection.RECONNECTING -> "reconnecting"
                AlertState.Connection.DISCONNECTED -> "disconnected"
            }
            val snapshot = runCatching { org.json.JSONObject(prefs.deliveryStatusSnapshot) }.getOrNull()
            val delivery = snapshot?.takeIf { it.optString("primary") == prefs.alertTransport }?.optJSONObject("delivery")
            val parts = DeliveryStatus.parts(
                prefs.alertTransport, prefs.fallbackTransport, prefs.websocketRecoveryRequested,
                conn, prefs.fcmFid.isNotBlank(), prefs.fcmSyncPending, prefs.fcmRegistrationStatus,
                delivery?.optString("state") ?: "unknown", delivery?.optString("activeTransport") ?: "unknown",
                fcmAvailable = com.google.firebase.FirebaseApp.getApps(this).isNotEmpty()
            )
            val status = SpannableStringBuilder("Alerts: ")
            val dark = (resources.configuration.uiMode and android.content.res.Configuration.UI_MODE_NIGHT_MASK) ==
                android.content.res.Configuration.UI_MODE_NIGHT_YES
            parts.forEachIndexed { index, part ->
                if (index > 0) status.append(" • ")
                val start = status.length
                status.append(part.text)
                val color = when (part.tone) {
                    DeliveryStatus.Tone.GOOD -> if (dark) 0xFF81C784.toInt() else 0xFF256029.toInt()
                    DeliveryStatus.Tone.WAITING -> if (dark) 0xFFFFC107.toInt() else 0xFF805500.toInt()
                    DeliveryStatus.Tone.ERROR -> if (dark) 0xFFEF9A9A.toInt() else 0xFFB71C1C.toInt()
                    DeliveryStatus.Tone.MUTED -> if (dark) 0xFFAAAAAA.toInt() else 0xFF666666.toInt()
                }
                status.setSpan(ForegroundColorSpan(color), start, status.length, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
            }
            statusView.text = status
        }
        findViewById<TextView>(R.id.server).text = "Server: ${prefs.serverUrl.removePrefix("https://").ifBlank { "(not set)" }}"
        findViewById<TextView>(R.id.last_sync).text = "Last sync with the PC: ${timestamp(prefs.lastControlSyncAtMs)}"
        findViewById<TextView>(R.id.last_alert).text =
            if (AlertState.lastAlertBody != null) {
                "Last alert: ${AlertState.lastAlertTitle}\n${AlertState.lastAlertBody}\n${AlertState.lastAlertAt}"
            } else {
                "No alerts since the app started"
            }
    }

    private fun showDeliveryDetails() {
        AlertDialog.Builder(this)
            .setTitle("Alert delivery status")
            .setMessage(
                "Last control update: ${timestamp(prefs.lastControlSyncAtMs)}\n" +
                    "Last FCM receipt (alert or control): ${timestamp(prefs.lastFcmReceiptAtMs)}\n\n" +
                    "FCM ready means registration is synced with no known registration problem, not a verified live connection. " +
                    "Off means not used for alert delivery; FCM can still receive control messages. " +
                    "Server delivery health is the last observed state. See diagnostics for errors."
            )
            .setPositiveButton("Close", null).show()
    }

    private fun timestamp(value: Long) =
        if (value > 0) DateFormat.getDateTimeInstance(DateFormat.MEDIUM, DateFormat.SHORT).format(java.util.Date(value)) else "never"

    private fun openDndSettings() {
        AppLog.event(this, "dnd_settings_opened")
        startActivity(Intent(Settings.ACTION_NOTIFICATION_POLICY_ACCESS_SETTINGS))
    }

    private fun requestNotifPermission() {
        if (Build.VERSION.SDK_INT >= 33 &&
            checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
        ) {
            AppLog.event(this, "notification_permission_requested")
            notifPermissionLauncher.launch(Manifest.permission.POST_NOTIFICATIONS)
        }
    }

    companion object {
        private const val COPY_MAX_CHARS = 200_000
        private val COLOR_TOGGLE_ON = 0xFF2E7D32.toInt()
        private val COLOR_TOGGLE_OFF = 0xFF757575.toInt()
    }
}
