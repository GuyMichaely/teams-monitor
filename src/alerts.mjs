// Phone alert delivery over FCM and the GUI's WebSocket hub.
// Each alert tries the preferred transport (config.alerts.transport), then the
// other one if that fails. Nothing is remembered between alerts. Both attempts
// carry the same alertId, so the phone rings at most once.

import { createSign, randomUUID } from "node:crypto";
import { resolveFcmConfig } from "./fcm-config.mjs";
import { readFcmRegistration } from "./fcm-registration.mjs";

const TRANSPORTS = ["fcm", "websocket"];
const FCM_SCOPE = "https://www.googleapis.com/auth/firebase.messaging";

export function primaryTransport(config) {
  const value = config?.alerts?.transport || "websocket";
  if (!TRANSPORTS.includes(value)) throw new Error(`unknown alerts.transport "${value}" (expected fcm or websocket)`);
  return value;
}
export const otherTransport = transport => transport === "fcm" ? "websocket" : "fcm";

/**
 * What the phone should do. It keeps its WebSocket open only when WebSocket is
 * preferred; with FCM preferred the WebSocket backup works only while connected.
 */
export function deliveryPolicy(config) {
  const primary = primaryTransport(config);
  return { primaryTransport: primary, fallbackTransport: otherTransport(primary), websocketWanted: primary === "websocket" };
}

const flatten = (value, max = 200) => {
  const text = String(value ?? "").replace(/\s+/g, " ").trim();
  return text.length > max ? text.slice(0, max - 1) + "…" : text;
};

/** Preferred transport, then the other. Never throws for delivery failures. */
async function deliver(payload, config, transports) {
  const primary = primaryTransport(config);
  const attempts = [];
  for (const transport of [primary, otherTransport(primary)]) {
    const started = Date.now();
    try {
      const detail = await transports[transport](payload, config);
      attempts.push({ transport, ok: true, ms: Date.now() - started, ...detail });
      return { delivered: transport, attempts };
    } catch (error) {
      attempts.push({ transport, ok: false, ms: Date.now() - started, error: String(error?.message || error).slice(0, 300) });
    }
  }
  return { delivered: null, attempts };
}

/**
 * Deliver one Teams alert. Never throws for delivery failures; returns
 * { alertId, delivered: "fcm" | "websocket" | null, attempts: [...] }.
 */
export async function sendAlert({ chat, author, text, time, tags = [] }, config, transports = { fcm: sendViaFcm, websocket: sendViaGuiHub }) {
  const primary = primaryTransport(config);
  const payload = {
    kind: "alert", alertId: randomUUID(),
    chat: String(chat ?? ""), author: String(author ?? ""), text: flatten(text), time: time || "",
    // Read by the installed Android app to keep its socket policy in sync.
    primaryTransport: primary, websocketWanted: String(primary === "websocket"),
    // "agent failed": a policy alert sent because the agent couldn't handle the message.
    ...(tags.length ? { tags: tags.join(",") } : {}),
  };
  return { alertId: payload.alertId, ...(await deliver(payload, config, transports)) };
}

/**
 * The agent's notify (rounds 2 and 4): its title and summary, alarm or notification,
 * and the messages it is about. chat/author/text keep the current phone app working:
 * it shows "Agent · <title>" over the summary. Fields are strings, as FCM data must be.
 * messages: [{ author, chat, text }]; tags: e.g. ["dry run"].
 */
export async function sendAgentAlert({ title, summary, alarm = true, messages = [], tags = [] }, config, transports = { fcm: sendViaFcm, websocket: sendViaGuiHub }) {
  const primary = primaryTransport(config);
  const listed = messages.slice(0, 5).map(m => ({ author: flatten(m.author, 60), chat: flatten(m.chat, 60), text: flatten(m.text, 140) }));
  const body = flatten(summary, 300) + (listed.length ? "\n" + listed.map(m => `${m.author} in ${m.chat}: ${m.text}`).join("\n") : "");
  const payload = {
    kind: "alert", alertId: randomUUID(), source: "agent",
    chat: flatten(title, 120), author: "Agent", text: body.slice(0, 1500), time: new Date().toISOString(),
    title: flatten(title, 120), summary: flatten(summary, 300), alarm: String(!!alarm), messages: JSON.stringify(listed),
    ...(tags.length ? { tags: tags.join(",") } : {}),
    primaryTransport: primary, websocketWanted: String(primary === "websocket"),
  };
  return { alertId: payload.alertId, ...(await deliver(payload, config, transports)) };
}

/**
 * A PC-side failure for the phone's Events list and failure alarm (kind "event", user
 * decision, November 28, 2026): event is monitor_down or monitor_recovered. Sent by the
 * GUI process, so its WebSocket transport is the GUI's own broadcast.
 */
export async function sendPhoneEvent({ event, message }, config, transports) {
  const payload = { kind: "event", eventId: randomUUID(), event: String(event), message: flatten(message, 300), at: new Date().toISOString() };
  return { eventId: payload.eventId, ...(await deliver(payload, config, transports)) };
}

// ---- WebSocket, via the GUI process that owns the phone sockets -------------

function guiBase(config) {
  const g = config?.gui || {};
  const host = g.host && !["0.0.0.0", "::"].includes(g.host) ? g.host : "127.0.0.1";
  return `http://${host.includes(":") ? `[${host}]` : host}:${g.port || 8090}`;
}

async function sendViaGuiHub(payload, config) {
  const token = process.env[config?.gui?.authTokenEnv || "GUI_TOKEN"];
  const response = await fetch(`${guiBase(config)}/api/alerts`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(payload), signal: AbortSignal.timeout(5000),
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(`GUI alert hub rejected the alert (HTTP ${response.status})`);
  if (!(Number(body.delivered) > 0)) throw new Error("no phone is connected to the WebSocket");
  return { phones: Number(body.delivered) };
}

// ---- FCM (raw HTTP v1, service-account JWT) ---------------------------------

let cachedToken = null; // { accessToken, expiresAt }

async function fcmAccessToken(account) {
  if (cachedToken && Date.now() < cachedToken.expiresAt - 60_000) return cachedToken.accessToken;
  const now = Math.floor(Date.now() / 1000);
  const encode = value => Buffer.from(JSON.stringify(value)).toString("base64url");
  const unsigned = encode({ alg: "RS256", typ: "JWT" }) + "." +
    encode({ iss: account.client_email, scope: FCM_SCOPE, aud: account.token_uri, iat: now, exp: now + 3600 });
  const jwt = unsigned + "." + createSign("RSA-SHA256").update(unsigned).sign(account.private_key, "base64url");
  const response = await fetch(account.token_uri, {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: jwt }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error(`FCM sign-in failed (HTTP ${response.status})`);
  const body = await response.json();
  cachedToken = { accessToken: body.access_token, expiresAt: Date.now() + body.expires_in * 1000 };
  return cachedToken.accessToken;
}

/**
 * Wake the phone over FCM so it fetches the current delivery policy (e.g. to
 * start its WebSocket after WebSocket became preferred). Best effort.
 */
export async function requestPhoneSync(config) {
  try { await sendViaFcm({ kind: "control", actions: "sync_policy" }, config); return { sent: true }; }
  catch (error) { return { sent: false, error: String(error?.message || error) }; }
}

export async function sendViaFcm(payload, config) {
  const fcm = await resolveFcmConfig(config?.alerts?.fcm || {});
  if (!fcm.serviceAccountValid || !fcm.projectId) throw new Error(`FCM is not configured (${fcm.serviceAccountFile})`);
  const registration = await readFcmRegistration();
  if (!registration) throw new Error("no phone registration yet: open the Android app once");
  const accessToken = await fcmAccessToken(fcm.serviceAccount);
  const data = Object.fromEntries(Object.entries({ ...payload, fcmSendStartedAt: new Date().toISOString() }).map(([key, value]) => [key, String(value ?? "")]));
  const target = registration.kind === "fid" ? { fid: registration.value } : { token: registration.value };
  const response = await fetch(`https://fcm.googleapis.com/v1/projects/${encodeURIComponent(fcm.projectId)}/messages:send`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${accessToken}` },
    body: JSON.stringify({ message: { ...target, data, android: { priority: "HIGH" } } }),
    signal: AbortSignal.timeout(15_000),
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    const code = body.error?.details?.find(detail => detail?.errorCode)?.errorCode || body.error?.status || "";
    throw new Error(`FCM rejected the alert (HTTP ${response.status}${code ? ` ${code}` : ""})`);
  }
  return { messageId: body.name || null };
}
