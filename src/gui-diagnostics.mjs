import { timingSafeEqual } from "node:crypto";
import { join } from "node:path";
import { DATA_DIR } from "./local-paths.mjs";
import { appendYamlLog } from './yaml-log.mjs';

export const DIAGNOSTICS_LOG = join(DATA_DIR, "gui-diagnostics.yaml");

export function tokenMatches(given, token) {
  if (!token) return true;
  const a = Buffer.from(given || "");
  const b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function authOk(header, token) {
  const m = /^Bearer\s+(.+)$/.exec(header || "");
  return !!m && tokenMatches(m[1], token);
}

export function logDiagnostic(kind, data = {}) {
  try {
    appendYamlLog(DIAGNOSTICS_LOG, { at: new Date().toISOString(), kind, ...data });
  } catch { /* diagnostics must never break the server */ }
}
