package com.guymichaely.teamsmonitor

import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.os.PowerManager
import android.provider.Settings
import android.text.InputType
import android.widget.Button
import android.widget.CheckBox
import android.widget.EditText
import android.widget.SeekBar
import android.widget.TextView
import android.widget.Toast
import androidx.appcompat.app.AppCompatActivity
import androidx.appcompat.widget.SwitchCompat
import androidx.core.widget.doAfterTextChanged

/**
 * Switches and the volume apply at once; the address, token and duration are saved
 * when leaving the screen (an invalid value is not saved).
 */
class SettingsActivity : AppCompatActivity() {

    private lateinit var prefs: Prefs
    private lateinit var urlField: EditText
    private lateinit var tokenField: EditText
    private lateinit var durationField: EditText
    private lateinit var graceField: EditText

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_settings)
        supportActionBar?.setDisplayHomeAsUpEnabled(true)
        prefs = Prefs(this)

        urlField = findViewById(R.id.server_url)
        tokenField = findViewById(R.id.token)
        durationField = findViewById(R.id.alarm_duration)
        urlField.setText(prefs.serverUrl.removePrefix("https://"))
        tokenField.setText(prefs.token)
        durationField.setText(prefs.alarmDurationSec.toString())
        graceField = findViewById(R.id.failure_grace)
        graceField.setText(prefs.failureGraceMinutes.toString())
        urlField.doAfterTextChanged {
            urlField.error = if (ServerUrl.normalize(it?.toString().orEmpty()) == null) getString(R.string.server_url_invalid) else null
        }

        findViewById<CheckBox>(R.id.show_token).setOnCheckedChangeListener { _, show ->
            tokenField.inputType = InputType.TYPE_CLASS_TEXT or
                if (show) InputType.TYPE_TEXT_VARIATION_VISIBLE_PASSWORD else InputType.TYPE_TEXT_VARIATION_PASSWORD
            tokenField.setSelection(tokenField.text.length)
        }

        bindSwitch(R.id.alarm_enabled, "alarmEnabled", prefs.alarmEnabled) { prefs.alarmEnabled = it }
        bindSwitch(R.id.alarm_screen_on, "alarmWhenScreenOn", prefs.alarmWhenScreenOn) { prefs.alarmWhenScreenOn = it }
        bindSwitch(R.id.notif_enabled, "notifEnabled", prefs.notifEnabled) { prefs.notifEnabled = it }
        bindSwitch(R.id.failure_notify, "failureNotify", prefs.failureNotify) { prefs.failureNotify = it }
        bindSwitch(R.id.failure_alarm, "failureAlarm", prefs.failureAlarm) { prefs.failureAlarm = it }

        val volume = findViewById<SeekBar>(R.id.alarm_volume)
        val volumeValue = findViewById<TextView>(R.id.volume_value)
        volume.progress = prefs.alarmVolume
        volumeValue.text = "${prefs.alarmVolume}%"
        volume.setOnSeekBarChangeListener(object : SeekBar.OnSeekBarChangeListener {
            override fun onProgressChanged(seekBar: SeekBar?, progress: Int, fromUser: Boolean) {
                volumeValue.text = "$progress%"
            }
            override fun onStartTrackingTouch(seekBar: SeekBar?) = AlertNotifier.stopAlarm("settings_volume_changed")
            override fun onStopTrackingTouch(seekBar: SeekBar?) {
                prefs.alarmVolume = volume.progress
                AppLog.event(this@SettingsActivity, "setting_changed", "alarmVolume=${prefs.alarmVolume}")
                // A short preview at the new volume.
                runCatching { AlertNotifier.playAlarm(this@SettingsActivity, prefs.alarmVolume / 100f, PREVIEW_MS, owner = EventFeed.OWNER_PREVIEW) }
            }
        })

        findViewById<Button>(R.id.battery_button).setOnClickListener {
            val unrestricted = getSystemService(PowerManager::class.java)?.isIgnoringBatteryOptimizations(packageName) == true
            // Android offers a prompt to grant the exemption but none to give it back:
            // turning it off is only possible in this app's App info > Battery.
            startActivity(
                if (unrestricted) Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:$packageName"))
                else Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, Uri.parse("package:$packageName"))
            )
        }
    }

    override fun onResume() {
        super.onResume()
        val unrestricted = getSystemService(PowerManager::class.java)?.isIgnoringBatteryOptimizations(packageName) == true
        findViewById<TextView>(R.id.battery_status).setText(
            if (unrestricted) R.string.battery_unrestricted else R.string.battery_optimized
        )
        findViewById<Button>(R.id.battery_button).setText(
            if (unrestricted) R.string.battery_open_list else R.string.battery_allow
        )
    }

    override fun onPause() {
        saveTextFields()
        super.onPause()
    }

    override fun onSupportNavigateUp(): Boolean {
        finish()
        return true
    }

    private fun bindSwitch(id: Int, name: String, initial: Boolean, set: (Boolean) -> Unit) {
        val switch = findViewById<SwitchCompat>(id)
        switch.isChecked = initial
        switch.setOnCheckedChangeListener { _, on ->
            set(on)
            AppLog.event(this, "setting_changed", "$name=$on")
        }
    }

    private fun saveTextFields() {
        val duration = durationField.text.toString().toIntOrNull()
        if (duration != null && duration in 1..300) {
            if (duration != prefs.alarmDurationSec) {
                prefs.alarmDurationSec = duration
                AppLog.event(this, "setting_changed", "alarmDurationSec=$duration")
            }
        } else {
            Toast.makeText(this, R.string.alarm_duration_invalid, Toast.LENGTH_LONG).show()
        }

        val grace = graceField.text.toString().toIntOrNull()
        if (grace != null && grace in 1..120) {
            if (grace != prefs.failureGraceMinutes) {
                prefs.failureGraceMinutes = grace
                AppLog.event(this, "setting_changed", "failureGraceMinutes=$grace")
            }
        } else {
            Toast.makeText(this, R.string.failure_grace_invalid, Toast.LENGTH_LONG).show()
        }

        val url = ServerUrl.normalize(urlField.text.toString())
        val token = tokenField.text.toString().trim()
        if (url == null) {
            Toast.makeText(this, R.string.server_url_invalid, Toast.LENGTH_LONG).show()
        }
        val urlChanged = url != null && url != prefs.serverUrl
        val tokenChanged = token != prefs.token
        if (!urlChanged && !tokenChanged) return
        if (urlChanged) prefs.serverUrl = url!!
        if (tokenChanged) prefs.token = token
        AppLog.event(this, "connection_changed", "server=${prefs.serverUrl} tokenConfigured=${prefs.token.isNotBlank()}")
        // Reconnect with the new address or token; a killed app waits for Start.
        if (RunControl.isKilled(this)) return
        NotificationTransport.sync(this)
        if (prefs.alertTransport == "websocket" || prefs.websocketRecoveryRequested) AlertService.reconnect(this)
    }

    companion object {
        private const val PREVIEW_MS = 1500L
    }
}
