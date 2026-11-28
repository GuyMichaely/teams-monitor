package com.guymichaely.teamsmonitor

import java.time.LocalDate

/**
 * Pure rules for the diagnostics log (no Android dependencies, unit tested): one file per
 * UTC day named yyyy-MM-dd.log, kept 30 days like the PC's run logs, 10 MB in total.
 */
object LogRetention {
    const val KEEP_DAYS = 30L
    const val MAX_TOTAL_BYTES = 10L * 1024 * 1024
    private val NAME = Regex("""^(\d{4}-\d{2}-\d{2})\.log$""")

    data class LogFile(val name: String, val bytes: Long)

    fun fileName(day: LocalDate): String = "$day.log"

    fun dayOf(name: String): LocalDate? =
        NAME.find(name)?.groupValues?.get(1)?.let { runCatching { LocalDate.parse(it) }.getOrNull() }

    /** Files older than KEEP_DAYS, then oldest first until the total fits; today's file is never chosen. */
    fun toDelete(
        files: List<LogFile>,
        today: LocalDate,
        keepDays: Long = KEEP_DAYS,
        maxBytes: Long = MAX_TOTAL_BYTES
    ): Set<String> {
        val dated = files.mapNotNull { file -> dayOf(file.name)?.let { it to file } }.sortedBy { it.first }
        val cutoff = today.minusDays(keepDays - 1)
        val delete = dated.filter { it.first.isBefore(cutoff) }.map { it.second.name }.toMutableSet()
        var total = dated.filter { it.second.name !in delete }.sumOf { it.second.bytes }
        for ((day, file) in dated) {
            if (total <= maxBytes) break
            if (file.name in delete || day == today) continue
            delete += file.name
            total -= file.bytes
        }
        return delete
    }

    /** The newest whole lines that fit in maxChars, oldest first. */
    fun newestWithin(lines: List<String>, maxChars: Int): List<String> {
        var chars = 0
        return lines.asReversed().takeWhile { line ->
            (chars + line.length + 1 <= maxChars).also { if (it) chars += line.length + 1 }
        }.asReversed()
    }
}
