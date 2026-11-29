// Tells the phone when the monitor has been down for a while without being stopped
// (user decision, November 28, 2026). The monitor and its fallback policies run in one
// process, so a dead monitor means no alerts at all. A stopped monitor removes its
// heartbeat file; a crashed or hung one leaves it behind, so a heartbeat with no live,
// polling process is the failure. The grace period is the Setup tab's setting.

export const DEFAULT_MONITOR_DOWN_MINUTES = 5;
export const MAX_MONITOR_DOWN_MINUTES = 120;

export const monitorDownMinutes = config => {
  const value = Number(config?.alerts?.monitorDownMinutes);
  return Number.isInteger(value) && value >= 1 && value <= MAX_MONITOR_DOWN_MINUTES ? value : DEFAULT_MONITOR_DOWN_MINUTES;
};

/**
 * One check per call. status() is orchestratorStatus(); send({ event, message }) delivers
 * to the phone. Sends monitor_down once per outage and monitor_recovered after it.
 */
export function createMonitorWatch({ status, graceMs, send, now = Date.now }) {
  let downSince = null, notified = false;
  return async function check() {
    const current = await status();
    const down = !!current.pid && !current.running;
    if (!down) {
      if (notified) await send({ event: "monitor_recovered", message: "The Teams monitor is running again." });
      downSince = null; notified = false;
      return { down: false };
    }
    downSince ??= now();
    const minutes = Math.round((now() - downSince) / 60_000);
    if (!notified && now() - downSince >= graceMs()) {
      notified = true;
      const why = current.stale ? "has stopped polling" : "is not running";
      await send({ event: "monitor_down", message: `The Teams monitor ${why} (for ${minutes} min). No alerts are being sent.` });
    }
    return { down: true, since: downSince, notified };
  };
}
