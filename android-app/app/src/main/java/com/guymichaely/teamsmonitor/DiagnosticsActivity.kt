package com.guymichaely.teamsmonitor

import android.app.AlertDialog
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Intent
import android.os.Bundle
import android.text.format.DateUtils
import android.text.format.Formatter
import android.widget.Button
import android.widget.TextView
import android.widget.Toast
import androidx.appcompat.app.AppCompatActivity
import java.time.Instant

/** Diagnostics for an agent: Copy (state + last 24 h), Export (state + everything), Clear log. */
class DiagnosticsActivity : AppCompatActivity() {

    private var busy = false

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_diagnostics)
        supportActionBar?.setDisplayHomeAsUpEnabled(true)

        findViewById<Button>(R.id.btn_copy_diagnostics).setOnClickListener { export(share = false) }
        findViewById<Button>(R.id.btn_share_diagnostics).setOnClickListener { export(share = true) }
        findViewById<Button>(R.id.btn_clear_diagnostics).setOnClickListener {
            AlertDialog.Builder(this)
                .setTitle(R.string.clear_diagnostics)
                .setMessage(R.string.clear_diagnostics_confirm)
                .setNegativeButton(android.R.string.cancel, null)
                .setPositiveButton(R.string.clear_diagnostics) { _, _ ->
                    AppLog.clear(this)
                    AppLog.event(this, "diagnostics_cleared")
                    refreshSummary()
                }
                .show()
        }
    }

    override fun onResume() {
        super.onResume()
        refreshSummary()
    }

    override fun onSupportNavigateUp(): Boolean {
        finish()
        return true
    }

    private fun export(share: Boolean) {
        if (busy) return
        busy = true
        setButtonsEnabled(false)
        val app = applicationContext
        Thread({
            val result = runCatching {
                val report = if (share) AppLog.report(app, since = null, maxChars = null)
                    else AppLog.report(app, since = Instant.now().minusSeconds(24 * 3600L), maxChars = COPY_MAX_CHARS)
                report to if (share) DiagnosticsExport.shareIntent(app, report) else null
            }
            runOnUiThread {
                busy = false
                if (isFinishing || isDestroyed) return@runOnUiThread
                setButtonsEnabled(true)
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

    private fun setButtonsEnabled(enabled: Boolean) {
        findViewById<Button>(R.id.btn_copy_diagnostics).isEnabled = enabled
        findViewById<Button>(R.id.btn_share_diagnostics).isEnabled = enabled
        findViewById<Button>(R.id.btn_clear_diagnostics).isEnabled = enabled
    }

    private fun refreshSummary() {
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

    companion object {
        private const val COPY_MAX_CHARS = 200_000
    }
}
