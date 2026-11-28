package com.guymichaely.teamsmonitor

import android.app.Application

/** Logs crashes with their stack trace before Android's default handler ends the process. */
class TmApp : Application() {
    override fun onCreate() {
        super.onCreate()
        val previous = Thread.getDefaultUncaughtExceptionHandler()
        Thread.setDefaultUncaughtExceptionHandler { thread, error ->
            runCatching {
                AppLog.event(this, "crash", "thread=${thread.name} ${error.stackTraceToString().replace("\n", " ⏎ ")}", maxDetails = 8_000)
            }
            previous?.uncaughtException(thread, error)
        }
    }
}
