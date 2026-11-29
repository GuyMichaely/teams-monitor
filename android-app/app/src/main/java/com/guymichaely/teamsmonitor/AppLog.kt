package com.guymichaely.teamsmonitor

import android.Manifest
import android.app.ActivityManager
import android.app.NotificationManager
import android.app.usage.UsageStatsManager
import android.content.Context
import android.content.pm.PackageManager
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.os.Build
import android.os.PowerManager
import android.util.Log
import androidx.core.app.NotificationManagerCompat
import java.io.File
import java.time.Instant
import java.time.LocalDate
import java.time.ZoneId
import java.time.ZoneOffset

/**
 * Diagnostics log for an agent to read (user decision, November 28, 2026): files/logs,
 * one file per UTC day, kept 30 days and 10 MB in total (LogRetention). Lines are
 * "timestamp | event | details"; message text is never logged, only alert IDs, which
 * match the PC's own log, and alert titles (author · chat) for the Events list.
 */
object AppLog {
    private const val TAG = "TeamsMonitor"
    private const val PRUNE_EVERY_APPENDS = 500
    private val lock = Any()
    private var prunedDay: LocalDate? = null
    private var appendsSincePrune = 0

    fun event(context: Context, name: String, details: String = "", maxDetails: Int = 2_000) {
        val safeDetails = redact(details).replace('\n', ' ').take(maxDetails)
        val now = Instant.now()
        val line = buildString {
            append(now)
            append(" | ")
            append(name)
            if (safeDetails.isNotBlank()) {
                append(" | ")
                append(safeDetails)
            }
        }
        Log.i(TAG, line)
        try {
            synchronized(lock) {
                val dir = logDir(context)
                val today = now.atZone(ZoneOffset.UTC).toLocalDate()
                if (prunedDay != today || ++appendsSincePrune >= PRUNE_EVERY_APPENDS) prune(dir, today)
                File(dir, LogRetention.fileName(today)).appendText(line + "\n")
            }
        } catch (_: Exception) {
            // Storage failure must not prevent an incoming alert from being handled.
            Log.w(TAG, "Unable to persist diagnostics entry")
        }
    }

    data class Summary(val days: Int, val events: Int, val bytes: Long, val oldest: Instant?)

    fun summary(context: Context): Summary = synchronized(lock) {
        val files = logFiles(context)
        val lines = files.sumOf { file -> file.useLines { seq -> seq.count { it.isNotBlank() } } }
        val oldest = files.firstOrNull()?.useLines { seq -> seq.firstOrNull() }
            ?.substringBefore(" | ")?.let { runCatching { Instant.parse(it) }.getOrNull() }
        Summary(files.size, lines, files.sumOf { it.length() }, oldest)
    }

    fun clear(context: Context) = synchronized(lock) {
        logFiles(context).forEach { it.delete() }
    }

    /** The newest [limit] Events entries (EventFeed), newest first. */
    fun recentEvents(context: Context, limit: Int): List<EventFeed.Entry> = synchronized(lock) {
        val out = mutableListOf<EventFeed.Entry>()
        for (file in logFiles(context).asReversed()) {
            for (line in file.readLines().asReversed()) {
                EventFeed.parse(line)?.let { out.add(it) }
                if (out.size >= limit) return@synchronized out
            }
        }
        out
    }

    /** Lines at or after [since] (all retained when null), oldest first. */
    private fun linesSince(context: Context, since: Instant?): List<String> = synchronized(lock) {
        val firstDay = since?.atZone(ZoneOffset.UTC)?.toLocalDate()
        logFiles(context)
            .filter { file -> firstDay == null || LogRetention.dayOf(file.name)?.isBefore(firstDay) == false }
            .flatMap { it.readLines() }
            .filter { line ->
                line.isNotBlank() && (since == null ||
                    runCatching { !Instant.parse(line.substringBefore(" | ")).isBefore(since) }.getOrDefault(true))
            }
    }

    /**
     * The text Copy and Export hand out: device and app state, then the log.
     * Copy passes the last 24 hours with a size cap (large clipboard text can fail);
     * Export passes everything retained.
     */
    @Suppress("DEPRECATION")
    fun report(context: Context, since: Instant?, maxChars: Int?): String {
        val app = context.applicationContext
        val prefs = Prefs(app)
        val pm = app.getSystemService(PowerManager::class.java)
        val nm = app.getSystemService(NotificationManager::class.java)
        val am = app.getSystemService(ActivityManager::class.java)
        val packageInfo = app.packageManager.getPackageInfo(app.packageName, 0)
        val versionCode = if (Build.VERSION.SDK_INT >= 28) packageInfo.longVersionCode else packageInfo.versionCode.toLong()
        val notificationsPermission = Build.VERSION.SDK_INT < 33 ||
            app.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED

        val all = linesSince(app, since)
        val lines = maxChars?.let { LogRetention.newestWithin(all, it) } ?: all
        val header = buildString {
            appendLine("TM diagnostics")
            appendLine("generated=${Instant.now()} phoneTimeZone=${ZoneId.systemDefault().id}")
            appendLine("Timestamps are UTC. State is as of generation. Alert IDs match the PC's event log; message text is not logged (alert titles, author · chat, are).")
            appendLine("package=${app.packageName} appVersion=${packageInfo.versionName} ($versionCode)")
            appendLine("android=${Build.VERSION.RELEASE} sdk=${Build.VERSION.SDK_INT} device=${Build.MANUFACTURER} ${Build.MODEL}")
            appendLine("killed=${RunControl.isKilled(app)} (FCM receiver off, no sync or WebSocket until Start)")
            appendLine("server=${redact(prefs.serverUrl).ifBlank { "(not set)" }} tokenConfigured=${prefs.token.isNotBlank()}")
            appendLine("websocket=${AlertState.connection} preferredTransport=${prefs.alertTransport} fallbackTransport=${prefs.fallbackTransport} websocketWanted=${prefs.websocketRecoveryRequested}")
            appendLine("fcmFidPresent=${prefs.fcmFid.isNotBlank()} fcmSyncPending=${prefs.fcmSyncPending} fcmRegistrationStatus=${prefs.fcmRegistrationStatus} fcmRegistrationUpdatedAt=${instantOrNever(prefs.fcmRegistrationUpdatedAtMs)}")
            appendLine("lastControlSyncAt=${instantOrNever(prefs.lastControlSyncAtMs)} lastFcmReceiptAt=${instantOrNever(prefs.lastFcmReceiptAtMs)}")
            appendLine("network=${networkSummary(app)}")
            appendLine("batteryOptimizationIgnored=${pm?.isIgnoringBatteryOptimizations(app.packageName) == true} powerSave=${pm?.isPowerSaveMode == true} backgroundRestricted=${if (Build.VERSION.SDK_INT >= 28) am?.isBackgroundRestricted else "n/a"} standbyBucket=${standbyBucket(app)}")
            appendLine("notificationPermission=$notificationsPermission notificationsEnabled=${NotificationManagerCompat.from(app).areNotificationsEnabled()} dndAccess=${nm?.isNotificationPolicyAccessGranted == true} interruptionFilter=${nm?.currentInterruptionFilter}")
            appendLine("channels=${nm?.notificationChannels?.joinToString(",") { "${it.id}:importance${it.importance}" }}")
            appendLine("alarmEnabled=${prefs.alarmEnabled} alarmWhenScreenOn=${prefs.alarmWhenScreenOn} notifEnabled=${prefs.notifEnabled} alarmVolume=${prefs.alarmVolume} alarmDurationSec=${prefs.alarmDurationSec}")
            appendLine("--- recent process exits (Android's record, newest first) ---")
            append(processExits(am, app.packageName))
            appendLine("--- log: ${if (since == null) "everything retained (${LogRetention.KEEP_DAYS} days)" else "since $since"}, ${lines.size} events" +
                (if (lines.size < all.size) ", ${all.size - lines.size} older ones left out for size" else "") + " ---")
        }
        val report = header + if (lines.isEmpty()) "(no events)\n" else lines.joinToString("\n", postfix = "\n")
        return DiagnosticsRedaction.redact(report, prefs.token)
    }

    fun networkSummary(context: Context): String {
        val cm = context.getSystemService(ConnectivityManager::class.java) ?: return "unknown"
        val network = cm.activeNetwork ?: return "none"
        val caps = cm.getNetworkCapabilities(network) ?: return "unknown"
        val transports = buildList {
            if (caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI)) add("wifi")
            if (caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR)) add("cellular")
            if (caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET)) add("ethernet")
            if (caps.hasTransport(NetworkCapabilities.TRANSPORT_VPN)) add("vpn")
        }
        return "${transports.ifEmpty { listOf("other") }.joinToString("+")}," +
            "validated=${caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED)}"
    }

    fun receiptDeviceState(context: Context): String = runCatching {
        val app = context.applicationContext
        val pm = app.getSystemService(PowerManager::class.java)
        val interactive = pm?.isInteractive == true
        val idle = pm?.isDeviceIdleMode == true
        val powerSave = pm?.isPowerSaveMode == true
        val exempt = pm?.isIgnoringBatteryOptimizations(app.packageName) == true
        "network=${networkSummary(app)},screenOn=$interactive,deviceIdle=$idle,powerSave=$powerSave,batteryOptimizationExempt=$exempt"
    }.getOrDefault("unavailable")

    private fun standbyBucket(context: Context): String {
        if (Build.VERSION.SDK_INT < 28) return "n/a"
        return when (val bucket = context.getSystemService(UsageStatsManager::class.java)?.appStandbyBucket) {
            UsageStatsManager.STANDBY_BUCKET_ACTIVE -> "active"
            UsageStatsManager.STANDBY_BUCKET_WORKING_SET -> "working_set"
            UsageStatsManager.STANDBY_BUCKET_FREQUENT -> "frequent"
            UsageStatsManager.STANDBY_BUCKET_RARE -> "rare"
            45 -> "restricted"
            null -> "unknown"
            else -> bucket.toString()
        }
    }

    /** Why the process ended before; explains gaps where alerts silently stopped. */
    private fun processExits(am: ActivityManager?, packageName: String): String {
        if (Build.VERSION.SDK_INT < 30 || am == null) return "(needs Android 11)\n"
        val exits = runCatching { am.getHistoricalProcessExitReasons(packageName, 0, 8) }.getOrDefault(emptyList())
        if (exits.isEmpty()) return "(none recorded)\n"
        return exits.joinToString("\n", postfix = "\n") {
            "${Instant.ofEpochMilli(it.timestamp)} reason=${exitReason(it.reason)} status=${it.status} " +
                "importance=${it.importance} description=${it.description.orEmpty()}"
        }
    }

    private fun exitReason(reason: Int): String = when (reason) {
        1 -> "exit_self"; 2 -> "signaled"; 3 -> "low_memory"; 4 -> "crash"; 5 -> "crash_native"
        6 -> "anr"; 7 -> "initialization_failure"; 8 -> "permission_change"; 9 -> "excessive_resource_usage"
        10 -> "user_requested"; 11 -> "user_stopped"; 12 -> "dependency_died"; 13 -> "other"
        14 -> "freezer"; 15 -> "package_state_change"; 16 -> "package_updated"
        else -> "unknown($reason)"
    }

    private fun instantOrNever(valueMs: Long): String =
        if (valueMs > 0L) Instant.ofEpochMilli(valueMs).toString() else "never"

    private fun logDir(context: Context): File =
        File(context.applicationContext.filesDir, "logs").apply { mkdirs() }

    private fun logFiles(context: Context): List<File> =
        logDir(context).listFiles().orEmpty()
            .filter { it.isFile && LogRetention.dayOf(it.name) != null }
            .sortedBy { it.name }

    private fun prune(dir: File, today: LocalDate) {
        prunedDay = today
        appendsSincePrune = 0
        val files = dir.listFiles().orEmpty().filter { it.isFile }
        val delete = LogRetention.toDelete(files.map { LogRetention.LogFile(it.name, it.length()) }, today)
        files.filter { it.name in delete }.forEach { it.delete() }
        // A runaway day alone past the cap keeps its newest half.
        val todayFile = File(dir, LogRetention.fileName(today))
        if (todayFile.length() > LogRetention.MAX_TOTAL_BYTES) {
            val tail = todayFile.readText().takeLast((LogRetention.MAX_TOTAL_BYTES / 2).toInt())
            todayFile.writeText(tail.substringAfter('\n'))
        }
    }

    private fun redact(value: String): String = value
        .replace(Regex("(?i)(access_token=)[^&\\s]+"), "$1<redacted>")
        .replace(Regex("(?i)(authorization:\\s*bearer\\s+)[^\\s]+"), "$1<redacted>")
}
