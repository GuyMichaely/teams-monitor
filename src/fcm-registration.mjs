// The phone's current Firebase Installation ID (FID), uploaded by the Android app.

import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DATA_DIR } from "./local-paths.mjs";

export const FCM_REGISTRATION_FILE = join(DATA_DIR, "fcm-registration.json");

export async function readFcmRegistration() {
  try {
    const value = JSON.parse(await readFile(FCM_REGISTRATION_FILE, "utf8"));
    return value?.value && ["fid", "token"].includes(value.kind) ? value : null;
  } catch { return null; }
}

// Uploads can arrive out of order (retries, WorkManager), so an older observation
// of a different ID never replaces a newer one.
export async function saveFcmRegistration({ fid, token, observedAt = null } = {}) {
  const kind = typeof fid === "string" && fid.trim() ? "fid" : "token";
  const value = String(kind === "fid" ? fid : token || "").trim();
  if (value.length < 8 || value.length > 4096) {
    throw Object.assign(new Error("invalid FCM registration identifier"), { httpCode: 400 });
  }
  const now = new Date().toISOString();
  const incoming = observedAt && Number.isFinite(Date.parse(observedAt)) ? new Date(observedAt).toISOString() : now;
  const current = await readFcmRegistration();
  if (current && current.value !== value && Date.parse(current.observedAt) > Date.parse(incoming)) {
    return { ...current, ignoredStale: true };
  }
  const registration = { kind, value, observedAt: incoming, updatedAt: now };
  await mkdir(DATA_DIR, { recursive: true });
  const temporary = `${FCM_REGISTRATION_FILE}.${process.pid}.tmp`;
  await writeFile(temporary, JSON.stringify(registration, null, 2) + "\n", { mode: 0o600 });
  await rename(temporary, FCM_REGISTRATION_FILE);
  return registration;
}
