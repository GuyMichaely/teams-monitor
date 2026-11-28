package com.guymichaely.teamsmonitor

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test
import java.time.LocalDate

class LogRetentionTest {
    private val today = LocalDate.parse("2026-11-28")
    private fun file(day: String, bytes: Long = 100) = LogRetention.LogFile("$day.log", bytes)

    @Test fun parsesOnlyDailyFileNames() {
        assertEquals(today, LogRetention.dayOf("2026-11-28.log"))
        assertNull(LogRetention.dayOf("diagnostics.log"))
        assertNull(LogRetention.dayOf("2026-11-28.log.tmp"))
        assertEquals("2026-11-28.log", LogRetention.fileName(today))
    }

    @Test fun keepsThirtyDaysIncludingToday() {
        val files = listOf(file("2026-10-29"), file("2026-10-30"), file("2026-11-28"))
        assertEquals(setOf("2026-10-29.log"), LogRetention.toDelete(files, today))
    }

    @Test fun deletesOldestUntilUnderTheCapButNeverToday() {
        val files = listOf(file("2026-11-25", 40), file("2026-11-26", 40), file("2026-11-27", 40), file("2026-11-28", 40))
        assertEquals(setOf("2026-11-25.log", "2026-11-26.log"), LogRetention.toDelete(files, today, maxBytes = 90))
        assertEquals(setOf("2026-11-27.log"), LogRetention.toDelete(listOf(file("2026-11-27", 10), file("2026-11-28", 500)), today, maxBytes = 90))
    }

    @Test fun ignoresOtherFiles() {
        assertEquals(emptySet<String>(), LogRetention.toDelete(listOf(LogRetention.LogFile("notes.txt", 1_000_000_000)), today, maxBytes = 10))
    }

    @Test fun newestWithinKeepsWholeNewestLines() {
        val lines = listOf("aaaa", "bbbb", "cccc")
        assertEquals(listOf("bbbb", "cccc"), LogRetention.newestWithin(lines, 10))
        assertEquals(lines, LogRetention.newestWithin(lines, 15))
        assertEquals(emptyList<String>(), LogRetention.newestWithin(lines, 3))
    }
}
