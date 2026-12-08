// Dashboard + JSON API + the phone's alert WebSocket (/ws/alerts), zero-dependency.
//
// Auth: if the env var named by config.gui.authTokenEnv (default GUI_TOKEN) is
// set, every /api/* request needs "Authorization: Bearer <token>" and the
// WebSocket needs ?access_token=<token>. Binds 127.0.0.1 by default; the phone
// reaches it through the existing Cloudflare tunnel.

import { createServer } from "node:http";
import { createHash, randomBytes } from "node:crypto";
import { closeSync, existsSync, openSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { execFileSync, spawn } from "node:child_process";
import { join } from "node:path";
import { DATA_DIR, ROOT } from "./local-paths.mjs";
import { loadConfig, saveConfig } from "./context.mjs";
import { listEventSessions, readEvents } from "./state.mjs";
import { readPoll } from "./poll-status.mjs";
import { hardStop } from "./orchestrator.mjs";
import { deliveryPolicy, requestPhoneSync, sendAlert, sendPhoneEvent, sendViaFcm } from "./alerts.mjs";
import { createMonitorWatch, MAX_MONITOR_DOWN_MINUTES, monitorDownMinutes } from "./monitor-watch.mjs";
import { readFcmRegistration, saveFcmRegistration } from "./fcm-registration.mjs";
import { resolveFcmConfig } from "./fcm-config.mjs";
import { supervisorStatus } from "./supervisor-status.mjs";
import { processRunId } from "./process-diagnostics.mjs";
import { authOk, logDiagnostic, tokenMatches } from "./gui-diagnostics.mjs";
import { TUNNEL_CONFIG, TUNNEL_TOKEN_ENV, tunnelConfigText } from "./tunnel-config.mjs";
import { DASHBOARD_PAGE, DOWNLOAD_PAGE } from "./dashboard-page.mjs";
import { bindNames, MAX_DELAY_SECONDS, matchPolicies, messageFacts, policiesOf, validatePolicies, withCurrentChatNames } from "./policies.mjs";
import { normalize } from "./rules.mjs";
import { CHATS_FILE, chatListReloadMinutes, readChatList } from "./chat-list.mjs";
import { agentRoute, agentSummary } from "./agent/gui-routes.mjs";
import { addStatusEntry, deleteStatusEntry, STATUSES, statusScheduleView } from "./status-schedule.mjs";

const STOP_FILE = join(DATA_DIR, "STOP");
const HEARTBEAT_FILE = join(DATA_DIR, "heartbeat.json");
const ORCH_LOG = join(DATA_DIR, "orchestrator.log");
const TUNNEL_LOG = join(DATA_DIR, "tunnel.log");
const TUNNEL_OUT_LOG = join(DATA_DIR, "tunnel.out.log");

// The policy language is shared with the dashboard (highlighting, completion, errors).
const POLICY_LANGUAGE = readFileSync(new URL("./policy-lang.mjs", import.meta.url), "utf8");

const httpError = (code, message) => Object.assign(new Error(message), { httpCode: code });
const sendJson = (res, status, value) => {
  res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  res.end(JSON.stringify(value));
};

async function readJsonBody(req, cap = 65_536) {
  let text = "";
  for await (const chunk of req) {
    text += chunk.toString("utf8");
    if (Buffer.byteLength(text) > cap) throw httpError(400, "payload too large");
  }
  try { return JSON.parse(text || "{}"); }
  catch { throw httpError(400, "invalid JSON"); }
}

// ---- monitor process ---------------------------------------------------------

function pidAlive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
}

/** Liveness from the heartbeat the monitor writes on every poll. */
export async function orchestratorStatus(pollIntervalMs) {
  let heartbeat = null;
  try { heartbeat = JSON.parse(await Bun.file(HEARTBEAT_FILE).text()); } catch {}
  if (!heartbeat) return { running: false, stale: false, pid: null, lastTickAt: null };
  const ageMs = Date.now() - Date.parse(heartbeat.at || 0);
  const fresh = ageMs < Math.max(2 * (pollIntervalMs || 15000), 45_000);
  const alive = pidAlive(heartbeat.pid);
  return { running: alive && fresh, stale: alive && !fresh, pid: heartbeat.pid || null, lastTickAt: heartbeat.at || null };
}

function startOrchestrator() {
  const out = openSync(ORCH_LOG, "a");
  try {
    const child = spawn(process.execPath, [join(ROOT, "src", "cli.mjs"), "run"], {
      detached: true, windowsHide: true, stdio: ["ignore", out, out], cwd: ROOT,
    });
    child.unref();
    return child.pid;
  } finally { closeSync(out); }
}

// ---- tunnel (the existing Cloudflare tunnel, run by token; never created or edited here) ----

// This install's cloudflared is the one started with this install's settings file.
function tunnelProcesses() {
  if (process.platform !== "win32") return [];
  const command = "$p = Get-CimInstance Win32_Process -Filter \"Name='cloudflared.exe'\" | " +
    `Where-Object { $_.CommandLine -match '(?i)tunnel\\s+run' -and $_.CommandLine.Contains('${TUNNEL_CONFIG.replace(/'/g, "''")}') } | ` +
    "Select-Object ProcessId; if ($p) { $p | ConvertTo-Json -Compress }";
  try {
    const out = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", command], { encoding: "utf8", windowsHide: true }).trim();
    if (!out) return [];
    const parsed = JSON.parse(out);
    return (Array.isArray(parsed) ? parsed : [parsed]).map(p => Number(p.ProcessId));
  } catch { return []; }
}

const tunnelStatus = () => {
  const pids = tunnelProcesses();
  return { running: pids.length > 0, pids };
};

function resolveCloudflared() {
  const candidates = [process.env.CLOUDFLARED_EXE, "C:\\Program Files (x86)\\cloudflared\\cloudflared.exe", "C:\\Program Files\\cloudflared\\cloudflared.exe"].filter(Boolean);
  for (const path of candidates) if (existsSync(path)) return path;
  try {
    const found = execFileSync("where.exe", ["cloudflared.exe"], { encoding: "utf8", windowsHide: true }).trim().split(/\r?\n/)[0];
    if (found) return found;
  } catch {}
  throw httpError(500, "cloudflared.exe not found; install it or set CLOUDFLARED_EXE");
}

function startTunnel(port) {
  const current = tunnelStatus();
  if (current.running) throw httpError(409, `already running (pid ${current.pids.join(", ")})`);
  const token = process.env[TUNNEL_TOKEN_ENV];
  if (!token) throw httpError(500, `${TUNNEL_TOKEN_ENV} is missing from .env`);
  writeFileSync(TUNNEL_CONFIG, tunnelConfigText(port));
  const out = openSync(TUNNEL_OUT_LOG, "a"), err = openSync(TUNNEL_LOG, "a");
  let child;
  try {
    // The token goes through the environment, not the command line other processes can read.
    child = spawn(resolveCloudflared(), ["--config", TUNNEL_CONFIG, "tunnel", "run"],
      { detached: true, stdio: ["ignore", out, err], cwd: ROOT, windowsHide: true, env: { ...process.env, [TUNNEL_TOKEN_ENV]: token } });
  } finally { closeSync(out); closeSync(err); }
  child.on("error", () => {});
  child.unref();
  return { pid: child.pid };
}

function stopTunnel() {
  const killed = [];
  for (const pid of tunnelProcesses()) {
    try { execFileSync("taskkill.exe", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true }); killed.push(pid); }
    catch { /* already exited */ }
  }
  return { killed: killed.length > 0, pids: killed, reason: killed.length ? null : "not-running" };
}

// ---- phone WebSocket hub ----------------------------------------------------
//
// Hand-rolled RFC6455. Server pings every 30s; a missed pong, peer close or
// error removes the socket. On connect the phone gets the current delivery policy.

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const alertClients = new Set();
const lifecycle = new WeakMap();
export const alertClientCount = () => alertClients.size;

function wsFrame(opcode, payload = Buffer.alloc(0)) {
  const length = payload.length;
  let header;
  if (length < 126) header = Buffer.from([0x80 | opcode, length]);
  else if (length < 65536) { header = Buffer.alloc(4); header[0] = 0x80 | opcode; header[1] = 126; header.writeUInt16BE(length, 2); }
  else { header = Buffer.alloc(10); header[0] = 0x80 | opcode; header[1] = 127; header.writeBigUInt64BE(BigInt(length), 2); }
  return Buffer.concat([header, payload]);
}

function trackClient(socket, { pingIntervalMs = 30_000, pongTimeoutMs = 10_000 } = {}) {
  let pendingPing = null, timeout = null, policyTimeout = null, dropped = false;
  const drop = reason => {
    if (dropped) return;
    dropped = true;
    clearInterval(interval); clearTimeout(timeout); clearTimeout(policyTimeout);
    alertClients.delete(socket);
    lifecycle.delete(socket);
    logDiagnostic("ws_connection_removed", { reason, remainingClients: alertClients.size });
    socket.destroy();
  };
  const interval = setInterval(() => {
    if (pendingPing) return;
    if (socket.destroyed || !socket.writable || socket.readableEnded) return drop("socket_ended");
    pendingPing = randomBytes(12);
    timeout = setTimeout(() => drop("pong_timeout"), pongTimeoutMs);
    timeout.unref?.();
    try { socket.write(wsFrame(0x9, pendingPing)); } catch { drop("ping_write_failed"); }
  }, pingIntervalMs);
  interval.unref?.();
  const pong = payload => {
    if (!pendingPing || !payload.equals(pendingPing)) return;
    pendingPing = null; clearTimeout(timeout); timeout = null;
  };
  const policy = state => {
    if (dropped) return;
    clearTimeout(policyTimeout);
    const actions = [`set_primary_${state.primaryTransport}`, state.websocketWanted ? "start_ws" : "stop_ws"];
    try { socket.write(wsFrame(0x1, Buffer.from(JSON.stringify({ kind: "control", actions })))); }
    catch { return drop("policy_write_failed"); }
    if (!state.websocketWanted) {
      // Give the phone a second to stop its service, then close a socket it no longer wants.
      policyTimeout = setTimeout(async () => {
        try {
          const current = deliveryPolicy(await loadConfig());
          if (dropped) return;
          if (current.websocketWanted) return policy(current);
          drop("delivery_policy_disabled");
        } catch (error) { logDiagnostic("ws_policy_check_failed", { error: error.message }); }
      }, 1000);
      policyTimeout.unref?.();
    }
  };
  alertClients.add(socket);
  lifecycle.set(socket, { drop, pong, policy });
  // Upgraded sockets can stay half-open after the peer's FIN; close is not enough.
  socket.once("end", () => drop("peer_end"));
  socket.once("close", () => drop("socket_closed"));
  socket.once("error", () => drop("socket_error"));
}

function broadcast(value) {
  const frame = wsFrame(0x1, Buffer.from(JSON.stringify(value), "utf8"));
  for (const socket of alertClients) {
    if (socket.destroyed || !socket.writable || socket.readableEnded) { lifecycle.get(socket)?.drop("socket_ended"); continue; }
    try { socket.write(frame); } catch { lifecycle.get(socket)?.drop("broadcast_write_failed"); }
  }
  return alertClients.size;
}

/** Consume masked client frames: answer pings, track pongs, honor closes. */
function wsOnData(socket, buf) {
  for (;;) {
    if (buf.length < 2) return buf;
    const opcode = buf[0] & 0x0f;
    let length = buf[1] & 0x7f, offset = 2;
    if (length === 126) { if (buf.length < 4) return buf; length = buf.readUInt16BE(2); offset = 4; }
    else if (length === 127) { if (buf.length < 10) return buf; length = Number(buf.readBigUInt64BE(2)); offset = 10; }
    const masked = buf[1] & 0x80;
    if (!masked || !Number.isSafeInteger(length) || length > 1_048_576 || (opcode >= 8 && (length > 125 || !(buf[0] & 0x80)))) {
      lifecycle.get(socket)?.drop("invalid_frame");
      return Buffer.alloc(0);
    }
    const maskOffset = offset;
    offset += 4;
    if (buf.length < offset + length) return buf;
    const mask = buf.subarray(maskOffset, maskOffset + 4);
    const payload = Buffer.from(buf.subarray(offset, offset + length));
    for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
    if (opcode === 0x8) {
      try { socket.write(wsFrame(0x8)); } catch {}
      lifecycle.get(socket)?.drop("peer_close");
      return Buffer.alloc(0);
    }
    if (opcode === 0x9) { try { socket.write(wsFrame(0xA, payload)); } catch {} }
    else if (opcode === 0xA) lifecycle.get(socket)?.pong(payload);
    buf = buf.subarray(offset + length);
  }
}

function handleUpgrade(req, socket, token, options, head) {
  const url = new URL(req.url, "http://x");
  if (url.pathname !== "/ws/alerts") return socket.destroy();
  // WebSocket clients can't set headers, so the token rides as ?access_token=.
  if (token && !tokenMatches(url.searchParams.get("access_token") || "", token)) {
    socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
    return socket.destroy();
  }
  const key = req.headers["sec-websocket-key"];
  if (!key) return socket.destroy();
  const accept = createHash("sha1").update(key + WS_GUID).digest("base64");
  socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" + `Sec-WebSocket-Accept: ${accept}\r\n\r\n`);
  socket.setNoDelay(true);
  trackClient(socket, options);
  logDiagnostic("ws_connection_added", { clients: alertClients.size });
  let buf = Buffer.alloc(0);
  const onData = data => {
    try { buf = wsOnData(socket, Buffer.concat([buf, data])); }
    catch { lifecycle.get(socket)?.drop("frame_parse_error"); }
  };
  socket.on("data", onData);
  if (head?.length) onData(head);
  loadConfig().then(config => lifecycle.get(socket)?.policy(deliveryPolicy(config)))
    .catch(error => logDiagnostic("ws_policy_check_failed", { error: error.message }));
}

// ---- API ----------------------------------------------------------------------

/** What the phone needs to know. Field names match the installed Android app. */
async function phoneControlState(config) {
  const registration = await readFcmRegistration();
  const agent = agentSummary(config);
  return {
    ...deliveryPolicy(config),
    fcm: { registrationStatus: registration ? "synced" : "unknown", registrationPresent: !!registration },
    // The phone's main screen shows the PC's mode, read only (round 4).
    agent: { mode: agent.mode, permissionSet: agent.setName, dryRun: agent.dryRun },
  };
}

async function overview() {
  const config = await loadConfig();
  const [orchestrator, poll, registration, fcm] = await Promise.all([
    orchestratorStatus(config.pollIntervalMs), readPoll(), readFcmRegistration(),
    resolveFcmConfig(config.alerts?.fcm || {}),
  ]);
  return {
    orchestrator, poll, stopRequested: existsSync(STOP_FILE),
    // When the chat list last changed (the monitor reloads it every chatListReloadMinutes): the dashboard rereads it then.
    chatListChangedAt: (() => { try { return statSync(CHATS_FILE).mtimeMs; } catch { return null; } })(),
    chatListReloadMinutes: chatListReloadMinutes(config),
    pollIntervalMs: config.pollIntervalMs || 15000,
    monitorDownMinutes: monitorDownMinutes(config),
    delivery: { ...deliveryPolicy(config), phonesConnected: alertClients.size,
      fcmConfigured: fcm.serviceAccountValid && !!fcm.projectId, fcmRegisteredAt: registration?.updatedAt || null },
    agent: agentSummary(config),
  };
}

async function route(req, res, url, { token, config }) {
  const { method } = req, path = url.pathname;
  if (method === "GET" && path === "/api/liveness") return sendJson(res, 200, { ok: true, pid: process.pid, runId: processRunId });
  if (method === "GET" && path === "/api/overview") return sendJson(res, 200, await overview());
  if (method === "GET" && path === "/api/events") {
    const limit = Math.min(Math.max(Number(url.searchParams.get("limit")) || 200, 1), 1000);
    return sendJson(res, 200, readEvents(limit, url.searchParams.get("session") || null));
  }
  if (method === "GET" && path === "/api/event-sessions") return sendJson(res, 200, listEventSessions());
  if (method === "GET" && path === "/api/supervisor/status") return sendJson(res, 200, await supervisorStatus());

  if (method === "POST" && path === "/api/start") {
    const current = await loadConfig();
    const status = await orchestratorStatus(current.pollIntervalMs);
    if (status.running || status.stale) return sendJson(res, 409, { ok: false, error: `already running (pid ${status.pid})` });
    rmSync(STOP_FILE, { force: true }); // a stale stop request must not kill the new run
    return sendJson(res, 200, { ok: true, pid: startOrchestrator() });
  }
  if (method === "POST" && path === "/api/stop") return sendJson(res, 200, { ok: true, ...hardStop() });

  if (method === "POST" && path === "/api/alerts") {
    // From the monitor process: broadcast to phones on /ws/alerts.
    const payload = await readJsonBody(req);
    if (payload?.kind !== "alert" || typeof payload.alertId !== "string") throw httpError(400, "invalid alert");
    return sendJson(res, 200, { ok: true, delivered: broadcast({ ...payload, at: new Date().toISOString() }) });
  }
  if (method === "POST" && path === "/api/test-alert") {
    const result = await sendAlert({ chat: "TM", author: "Test", text: "Test alert from the dashboard", time: new Date().toISOString() }, await loadConfig());
    logDiagnostic("test_alert", { delivered: result.delivered, attempts: result.attempts.map(a => ({ transport: a.transport, ok: a.ok, error: a.error })) });
    return sendJson(res, 200, { ok: true, ...result });
  }

  if (method === "PUT" && path === "/api/config/alerts") {
    const body = await readJsonBody(req);
    if (!["fcm", "websocket"].includes(body.transport)) throw httpError(400, "transport must be fcm or websocket");
    const current = await loadConfig();
    current.alerts = { ...current.alerts, transport: body.transport };
    delete current.alerts.fallbackTransport; // the other transport is always the backup now
    await saveConfig(current);
    const policy = deliveryPolicy(current);
    for (const socket of alertClients) lifecycle.get(socket)?.policy(policy);
    // A phone without an open socket only hears about the change over FCM.
    void requestPhoneSync(current);
    return sendJson(res, 200, { ok: true, ...policy });
  }
  if (method === "PUT" && path === "/api/config/monitor-down") {
    const { minutes } = await readJsonBody(req);
    if (!Number.isInteger(minutes) || minutes < 1 || minutes > MAX_MONITOR_DOWN_MINUTES) throw httpError(400, `minutes must be 1–${MAX_MONITOR_DOWN_MINUTES}`);
    const current = await loadConfig();
    current.alerts = { ...current.alerts, monitorDownMinutes: minutes };
    await saveConfig(current);
    return sendJson(res, 200, { ok: true, minutes });
  }
  if (method === "PUT" && path === "/api/config/poll-interval") {
    const { pollIntervalMs } = await readJsonBody(req);
    if (!Number.isInteger(pollIntervalMs) || pollIntervalMs < 1000 || pollIntervalMs > 300000) throw httpError(400, "pollIntervalMs must be 1000–300000");
    const current = await loadConfig();
    current.pollIntervalMs = pollIntervalMs;
    await saveConfig(current);
    return sendJson(res, 200, { ok: true, pollIntervalMs });
  }

  if (method === "GET" && path === "/api/policies") {
    const current = await loadConfig();
    return sendJson(res, 200, { policies: withCurrentChatNames(policiesOf(current), readChatList()), usingDefaults: current.alerts?.policies === undefined, maxDelaySeconds: MAX_DELAY_SECONDS });
  }
  if (method === "PUT" && path === "/api/policies") {
    const { policies } = await readJsonBody(req, 262_144);
    try { validatePolicies(policies); } catch (error) { throw httpError(400, error.message); }
    const bound = bindNames(policies, readChatList());
    const current = await loadConfig();
    current.alerts = { ...current.alerts, policies: bound };
    await saveConfig(current);
    return sendJson(res, 200, { ok: true, policies: bound });
  }
  if (method === "POST" && path === "/api/policies/try") {
    // Evaluate a sample message against a (possibly unsaved) list of policies.
    const { policies, sample = {} } = await readJsonBody(req, 262_144);
    try { validatePolicies(policies); } catch (error) { throw httpError(400, error.message); }
    const threadId = typeof sample.chatId === "string" && sample.chatId ? sample.chatId : null;
    // sample.mentions is what the dashboard's box says, e.g. "me, Dana Cohen": each is a
    // mention of that person (by user ID when the people list knows the name), labelled as typed.
    const list = readChatList();
    const me = (await loadConfig()).alerts?.mentionNames || [];
    const mentions = String(sample.mentions || "").split(",").map(name => name.trim()).filter(Boolean).map(name => name.toLowerCase() === "me"
      ? { id: list?.me || null, name: me[0] || "me" }
      : { id: (list?.people || []).find(person => normalize(person.name) === normalize(name))?.id || null, name });
    const facts = messageFacts({ chat: sample.chatName, threadId, me, meId: list?.me || null,
      message: { author: "", text: String(sample.text || ""), mentions } });
    return sendJson(res, 200, { ok: true, ...matchPolicies(bindNames(policies, list), facts) });
  }
  // Scheduled Teams status changes; the monitor applies them while it runs (status-schedule.mjs).
  if (method === "GET" && path === "/api/status-schedule") {
    return sendJson(res, 200, { entries: statusScheduleView(), statuses: Object.fromEntries(Object.entries(STATUSES).map(([key, value]) => [key, value.label])) });
  }
  if (method === "POST" && path === "/api/status-schedule") {
    const body = await readJsonBody(req);
    try { return sendJson(res, 200, { ok: true, entry: addStatusEntry(body || {}) }); }
    catch (error) { throw httpError(error.httpCode || 500, error.message); }
  }
  if (method === "DELETE" && path.startsWith("/api/status-schedule/")) {
    if (!deleteStatusEntry(decodeURIComponent(path.slice("/api/status-schedule/".length)))) throw httpError(404, "no such entry");
    return sendJson(res, 200, { ok: true });
  }
  if (method === "GET" && path === "/api/chats") {
    const { me: _me, ...list } = readChatList() || { loadedAt: null, chats: [] };
    return sendJson(res, 200, { otherChats: [], people: [], ...list });
  }

  if (method === "POST" && path === "/api/fcm/register") {
    const body = await readJsonBody(req);
    const registration = await saveFcmRegistration({ fid: body.fid, token: body.token, observedAt: body.observedAt });
    return sendJson(res, 200, { ok: true, registered: true, kind: registration.kind, updatedAt: registration.updatedAt });
  }
  if (method === "POST" && path === "/api/control/sync") {
    // Phone safety sync; it may carry the current FID to repair a missed upload.
    const body = await readJsonBody(req);
    if (typeof body.fid === "string" && body.fid.trim()) await saveFcmRegistration({ fid: body.fid, observedAt: body.registrationUpdatedAt });
    return sendJson(res, 200, { ok: true, ...(await phoneControlState(await loadConfig())) });
  }

  const monitorRunning = async () => (await orchestratorStatus((await loadConfig()).pollIntervalMs)).running;
  if (await agentRoute(req, res, url, { sendJson, readJsonBody, httpError, monitorRunning })) return;

  if (method === "GET" && path === "/api/tunnel/status") return sendJson(res, 200, tunnelStatus());
  if (method === "POST" && path === "/api/tunnel/start") return sendJson(res, 200, { ok: true, ...startTunnel(config?.gui?.port ?? 8090) });
  if (method === "POST" && path === "/api/tunnel/stop") return sendJson(res, 200, { ok: true, ...stopTunnel() });

  return sendJson(res, 404, { ok: false, error: "not found" });
}

export function startGui(config, websocketOptions) {
  const g = config?.gui || {};
  const token = process.env[g.authTokenEnv || "GUI_TOKEN"] || null;
  const port = g.port ?? 8090;
  const host = g.host || "127.0.0.1";

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url, "http://x");
      if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
        // no-store: after an update the browser must not keep showing the old page.
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
        return res.end(DASHBOARD_PAGE);
      }
      if (req.method === "GET" && url.pathname === "/policy-lang.mjs") {
        res.writeHead(200, { "Content-Type": "text/javascript; charset=utf-8", "Cache-Control": "no-store" });
        return res.end(POLICY_LANGUAGE);
      }
      // Public download page (no token needed): it starts the APK download from the GitHub release.
      if (["GET", "HEAD"].includes(req.method) && url.pathname === "/app-debug.apk") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" });
        return res.end(req.method === "HEAD" ? undefined : DOWNLOAD_PAGE);
      }
      if (!url.pathname.startsWith("/api/")) return sendJson(res, 404, { ok: false, error: "not found" });
      if (token && !authOk(req.headers.authorization, token)) return sendJson(res, 401, { ok: false, error: "unauthorized" });
      await route(req, res, url, { token, config });
    } catch (error) {
      if (!res.headersSent) sendJson(res, error.httpCode || 500, { ok: false, error: error.message });
    }
  });

  const ownedSockets = new Set();
  server.on("upgrade", (req, socket, head) => {
    ownedSockets.add(socket);
    socket.once("close", () => ownedSockets.delete(socket));
    handleUpgrade(req, socket, token, websocketOptions, head);
  });
  server.listen(port, host, () => console.error(`GUI listening on http://${host}:${server.address().port}` +
    (token ? "" : ` (OPEN: no ${g.authTokenEnv || "GUI_TOKEN"} set)`)));

  // The phone hears about a dead monitor from here: this process owns the phone sockets.
  let watchConfig = config;
  const watch = createMonitorWatch({
    status: async () => {
      try { watchConfig = await loadConfig(); } catch { /* keep the last valid config */ }
      return orchestratorStatus(watchConfig.pollIntervalMs);
    },
    graceMs: () => monitorDownMinutes(watchConfig) * 60_000,
    send: async event => {
      const result = await sendPhoneEvent(event, watchConfig, {
        fcm: sendViaFcm,
        websocket: async payload => {
          const phones = broadcast(payload);
          if (!phones) throw new Error("no phone is connected to the WebSocket");
          return { phones };
        },
      });
      logDiagnostic("phone_event_sent", { event: event.event, delivered: result.delivered, attempts: result.attempts.map(a => ({ transport: a.transport, ok: a.ok, error: a.error })) });
    },
  });
  const watchTimer = setInterval(() => watch().catch(error => logDiagnostic("monitor_watch_failed", { error: error.message })), 30_000);
  watchTimer.unref?.();

  return { server, close: () => {
    clearInterval(watchTimer);
    for (const socket of ownedSockets) { lifecycle.get(socket)?.drop("server_shutdown"); socket.destroy(); }
    return new Promise(resolve => server.close(resolve));
  } };
}
