import { getStore } from "../shims/blobs-kv-shim.mjs";

import { ENV } from "../shims/env.mjs";
// ============================================================
// KIH Settings — user-saveable trading settings (no env edit needed).
// Stored in Netlify Blobs so the control panel can read/write them.
// GET  /.netlify/functions/settings           → current settings
// POST /.netlify/functions/settings {maxTradesPerDay, riskPct, ...}
// Settings here OVERRIDE env defaults at runtime (see settingsValue()).
// ============================================================
const STORE = "kih-trades";
async function blobStore() {
  return getStore(STORE);
}

// Whitelist of settings a user may change from the panel.
const ALLOWED = {
  maxTradesPerDay:      { type: "int",   min: 0,  max: 50 },
  maxTradesPerDayLive:  { type: "int",   min: 0,  max: 20 },
  riskPct:              { type: "float", min: 0.1, max: 5 },
  riskPctLive:          { type: "float", min: 0.1, max: 2 },
  alertProximityPct:    { type: "float", min: 0.1, max: 5 },  // % to SL/TP that triggers an alert
  intradayWatchEnabled: { type: "bool" },                      // toggle hourly intraday scan emails on/off
};

function clamp(spec, v) {
  if (spec.type === "bool") return v === true || v === "true" || v === 1 ? true : false;
  let n = spec.type === "int" ? parseInt(v) : parseFloat(v);
  if (isNaN(n)) return null;
  return Math.max(spec.min, Math.min(spec.max, n));
}

export async function loadSettings() {
  try {
    const store = await blobStore();
    return (await store.get("settings", { type: "json" })) || {};
  } catch { return {}; }
}

// Resolve a setting: saved value wins, else env fallback, else default.
export async function settingsValue(key, envName, dflt) {
  const s = await loadSettings();
  if (s[key] != null) return s[key];
  const e = ENV[envName];
  if (e != null && e !== "") return /PCT|RISK/i.test(envName) ? parseFloat(e) : (Number.isInteger(dflt) ? parseInt(e) : e);
  return dflt;
}

export default async (req) => {
  const store = await blobStore();
  if (req.method === "GET") {
    const s = (await store.get("settings", { type: "json" })) || {};
    return Response.json({ ok: true, settings: s });
  }
  if (req.method === "POST") {
    let body; try { body = await req.json(); } catch { return Response.json({ ok: false, error: "bad JSON" }, { status: 400 }); }
    const current = (await store.get("settings", { type: "json" })) || {};
    const applied = {}, rejected = {};
    for (const [k, v] of Object.entries(body)) {
      if (!ALLOWED[k]) { rejected[k] = "not a settable field"; continue; }
      const c = clamp(ALLOWED[k], v);
      if (c == null) { rejected[k] = "invalid number"; continue; }
      current[k] = c; applied[k] = c;
    }
    await store.setJSON("settings", current);
    return Response.json({ ok: true, applied, rejected, settings: current });
  }
  return new Response("GET or POST", { status: 405 });
};
