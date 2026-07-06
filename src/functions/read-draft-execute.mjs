import { getStore } from "../shims/blobs-kv-shim.mjs";

import { ENV } from "../shims/env.mjs";
// ============================================================
// KIH Draft Reader → Execute
// Reads the latest "KIH Morning Deep Scan" DRAFT from Gmail,
// extracts the JSON setup block, dedups against what it's already
// processed, and POSTs new setups to the execution leg.
//
// This exists because the Claude routine's network is restricted
// (can't POST out), but it CAN create a draft. So Netlify reaches
// IN to Gmail, reads the draft, and does the execution itself.
//
// SAFETY: a processed-report log (Netlify Blobs) ensures the same
// report is never executed twice, even if the draft lingers.
// The execution leg's own per-trade idempotency is a second layer.
//
// Requires Gmail API access via a Google OAuth refresh token:
//   GOOGLE_CLIENT_ID
//   GOOGLE_CLIENT_SECRET
//   GOOGLE_REFRESH_TOKEN
//   (the token must have gmail.readonly or gmail.modify scope)
// ============================================================

const STORE = "kih-trades";

async function blobStore() {
  return getStore(STORE);
}

// --- Google OAuth: exchange refresh token for a short-lived access token ---
async function getGoogleAccessToken() {
  const id = ENV.GOOGLE_CLIENT_ID;
  const secret = ENV.GOOGLE_CLIENT_SECRET;
  const refresh = ENV.GOOGLE_REFRESH_TOKEN;
  if (!id || !secret || !refresh) throw new Error("Missing Google OAuth env (CLIENT_ID/SECRET/REFRESH_TOKEN)");
  const body = new URLSearchParams({
    client_id: id, client_secret: secret,
    refresh_token: refresh, grant_type: "refresh_token"
  });
  const r = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body
  });
  const j = await r.json();
  if (!j.access_token) throw new Error("Google token exchange failed: " + JSON.stringify(j).slice(0, 200));
  return j.access_token;
}

async function gmail(path, token) {
  const r = await fetch("https://gmail.googleapis.com/gmail/v1/users/me" + path, {
    headers: { Authorization: `Bearer ${token}` }
  });
  if (!r.ok) throw new Error(`Gmail ${r.status} ${path}: ${(await r.text()).slice(0, 160)}`);
  return r.json();
}

// Decode Gmail's base64url body parts into text.
function decodeBody(payload) {
  let out = "";
  const walk = (p) => {
    if (!p) return;
    if (p.body && p.body.data) {
      out += Buffer.from(p.body.data.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8");
    }
    if (p.parts) p.parts.forEach(walk);
  };
  walk(payload);
  return out;
}

// Pull the JSON array between the markers. Returns {setups, reason} so callers
// can see WHY parsing failed (for diagnostics).
function extractSetupsDiag(text) {
  const m = text.match(/===SETUPS_JSON_START===([\s\S]*?)===SETUPS_JSON_END===/);
  if (!m) return { setups: null, reason: "markers not found (no ===SETUPS_JSON_START===...END=== block)" };
  let raw = m[1].trim();
  raw = raw.replace(/^```(json)?/i, "").replace(/```$/i, "").trim();
  // common breakage: curly/smart quotes from rich-text editors
  const hadSmart = /[\u201C\u201D\u2018\u2019]/.test(raw);
  let fixed = raw.replace(/[\u201C\u201D]/g, '"').replace(/[\u2018\u2019]/g, "'");
  // common breakage #2: stray control chars (newlines/tabs) and exotic spaces
  // pasted INSIDE the JSON. Detect, then neutralize: turn raw newlines/tabs
  // into spaces and strip other control chars so JSON.parse succeeds.
  const hadCtrl = /[\u0000-\u0019]/.test(fixed) || /[\u00A0\u2028\u2029]/.test(fixed);
  fixed = fixed
    .replace(/[\u00A0\u2028\u2029]/g, " ")        // non-breaking / line separators → space
    .replace(/[\u0009\u000A\u000D]+/g, " ")        // tab / newline / CR → space
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, ""); // other control chars → drop
  try {
    const arr = JSON.parse(fixed);
    if (!Array.isArray(arr)) return { setups: null, reason: "JSON parsed but is not an array" };
    const notes = [hadSmart && "fixed smart quotes", hadCtrl && "fixed stray line breaks/control chars"].filter(Boolean);
    return { setups: arr, reason: notes.length ? `ok (${notes.join("; ")})` : "ok" };
  } catch (e) {
    return { setups: null, reason: `JSON parse failed: ${e.message}${hadSmart ? " (smart quotes)" : ""}${hadCtrl ? " (control chars present)" : ""}` };
  }
}
function extractSetups(text) { return extractSetupsDiag(text).setups; }

// Stable fingerprint of a report so we never execute the same one twice.
function reportHash(setups) {
  const s = JSON.stringify(setups.map(x => [x.symbol, x.direction, x.entry, x.stopLoss]).sort());
  let h = 0; for (let i = 0; i < s.length; i++) { h = (h * 31 + s.charCodeAt(i)) | 0; }
  return "rpt_" + (h >>> 0).toString(16);
}

export const runExecutor = async (req) => {
  try {
    const token = await getGoogleAccessToken();

    // 1. Find the most recent draft whose subject is our report.
    const drafts = await gmail("/drafts?maxResults=10", token);
    if (!drafts.drafts || !drafts.drafts.length) {
      return json({ ok: true, status: "no-drafts", message: "No drafts found." });
    }

    // 2. Walk drafts newest-first, find the KIH report with a parseable JSON block.
    const debug = (() => { try { return new URL(req.url).searchParams.get("debug") === "1"; } catch { return false; } })();
    const diag = [];
    let found = null;
    for (const d of drafts.drafts) {
      const full = await gmail(`/drafts/${d.id}?format=full`, token);
      const payload = full.message?.payload;
      const headers = payload?.headers || [];
      const subject = (headers.find(h => h.name.toLowerCase() === "subject") || {}).value || "";
      const subjectMatch = /KIH Morning Deep Scan/i.test(subject);
      const text = decodeBody(payload);
      const { setups, reason } = subjectMatch ? extractSetupsDiag(text) : { setups: null, reason: "subject does not match 'KIH Morning Deep Scan'" };
      if (debug) diag.push({ draftId: d.id, subject: subject.slice(0, 60), subjectMatch, jsonResult: reason, setupCount: setups ? setups.length : 0 });
      const internalDate = Number(full.message?.internalDate || 0);
      if (setups && setups.length) { found = { draftId: d.id, subject, setups, internalDate }; if (!debug) break; }
    }

    if (debug) {
      return json({ ok: true, status: "debug", draftsScanned: drafts.drafts.length, drafts: diag,
        note: "subjectMatch must be true AND jsonResult must say 'ok' for a draft to execute." });
    }

    if (!found) {
      return json({ ok: true, status: "no-report", message: "No KIH report draft with a valid SETUPS_JSON block found. Run with ?debug=1 to see why." });
    }

    // 2b. FRESHNESS GUARD — never execute a stale draft.
    // Default max age 6 hours; override with DRAFT_MAX_AGE_HOURS.
    const maxAgeMs = (parseFloat(ENV.DRAFT_MAX_AGE_HOURS || "6")) * 60 * 60 * 1000;
    const ageMs = found.internalDate ? (Date.now() - found.internalDate) : Infinity;
    if (ageMs > maxAgeMs) {
      const ageHrs = found.internalDate ? (ageMs / 3600000).toFixed(1) : "unknown";
      return json({
        ok: true, status: "stale-draft-skipped",
        message: `Latest KIH draft is ${ageHrs}h old (max ${ENV.DRAFT_MAX_AGE_HOURS || "6"}h) — NOT executing. Stale drafts are skipped for safety.`,
        draftAgeHours: ageHrs
      });
    }

    // 3. Dedup: have we already executed this exact report?
    const store = await blobStore();
    const hash = reportHash(found.setups);
    let processed = [];
    try { processed = (await store.get("processed-reports", { type: "json" })) || []; } catch {}
    if (processed.includes(hash)) {
      return json({ ok: true, status: "already-processed", hash, message: "This report was already executed — skipping." });
    }

        // 4. Email the report to the inbox FIRST (so you have it before any trade fires).
    const { sendEmail } = await import("./_notify.mjs");
    const gc = { "A+": "#10b981", "A": "#34d399", "B+": "#fbbf24", "B": "#f87171", "C": "#94a3b8" };
    const gcBg = { "A+": "#064e3b", "A": "#065f46", "B+": "#78350f", "B": "#7f1d1d", "C": "#1e293b" };
    const gcText = { "A+": "#6ee7b7", "A": "#34d399", "B+": "#fbbf24", "B": "#f87171", "C": "#94a3b8" };
    const now = new Date().toLocaleString("en-US", { timeZone: "America/Chicago" });
    const acctType = (ENV.TRADELOCKER_ACCOUNT_TYPE || "demo").toUpperCase();
    const setupCards = found.setups.map(s => {
      const gradeColor = gc[s.grade] || "#94a3b8";
      const dirBg = s.direction === "Long" ? "#1e3a5f" : "#4a1942";
      const dirText = s.direction === "Long" ? "#93c5fd" : "#f0abfc";
      const autoFire = ["A+", "A"].includes(s.grade);
      return `<div style="border:1px solid ${gradeColor}44;border-left:4px solid ${gradeColor};border-radius:10px;padding:14px;margin:10px 0;background:#0f0f1a"><div style="display:flex;justify-content:space-between;align-items:flex-start;margin-bottom:10px"><div><div style="font-size:16px;font-weight:800;color:#f1f5f9">${s.symbol}</div><div style="font-size:11px;color:#566070;margin-top:2px">${autoFire ? "Auto-placing now" : "Confirm prompt sent"}</div></div><div style="display:flex;flex-direction:column;align-items:flex-end;gap:4px"><span style="background:${gcBg[s.grade]||"#1e293b"};color:${gcText[s.grade]||"#94a3b8"};border:1px solid ${gradeColor}40;border-radius:20px;padding:3px 12px;font-size:12px;font-weight:800">${s.grade}</span><span style="background:${dirBg};color:${dirText};border-radius:20px;font-size:10px;padding:2px 8px;font-weight:700">${s.direction}</span></div></div><div style="display:grid;grid-template-columns:1fr 1fr 1fr 1fr;gap:6px"><div style="background:#1a1a2e;border-radius:6px;padding:8px;text-align:center"><div style="font-size:9px;color:#566070;text-transform:uppercase;letter-spacing:.5px;margin-bottom:3px">Entry</div><div style="font-size:11px;font-weight:700;color:#93c5fd;font-family:monospace">${s.entry}</div></div><div style="background:#2a1010;border-radius:6px;padding:8px;text-align:center"><div style="font-size:9px;color:#566070;text-transform:uppercase;letter-spacing:.5px;margin-bottom:3px">SL</div><div style="font-size:11px;font-weight:700;color:#f87171;font-family:monospace">${s.stopLoss ?? s.stop ?? "—"}</div></div><div style="background:#0d2a1a;border-radius:6px;padding:8px;text-align:center"><div style="font-size:9px;color:#566070;text-transform:uppercase;letter-spacing:.5px;margin-bottom:3px">TP1</div><div style="font-size:11px;font-weight:700;color:#10b981;font-family:monospace">${s.takeProfit ?? s.tp1 ?? "—"}</div></div><div style="background:#13131e;border-radius:6px;padding:8px;text-align:center"><div style="font-size:9px;color:#566070;text-transform:uppercase;letter-spacing:.5px;margin-bottom:3px">Size</div><div style="font-size:11px;font-weight:700;color:#fbbf24;font-family:monospace">${s.size ?? "auto"}</div></div></div></div>`;
    }).join("");
    const reportHtml = `<div style="max-width:640px;margin:0 auto;font-family:Arial,sans-serif;background:#09090f;color:#f1f5f9;padding:28px;border-radius:14px"><div style="text-align:center;border-bottom:1px solid #2a2a42;padding-bottom:16px;margin-bottom:18px"><div style="font-size:11px;letter-spacing:3px;color:#fbbf24;font-weight:700;text-transform:uppercase">Kingdom Impact Holdings</div><div style="font-size:22px;font-weight:800;margin-top:6px">KIH Morning Deep Scan</div><div style="font-size:12px;color:#566070;margin-top:4px">${now} CST · ${found.setups.length} setup(s) executing · ${acctType}</div></div><div style="background:#064e3b22;border:1px solid #10b98140;border-radius:8px;padding:10px 14px;margin-bottom:14px;font-size:13px;color:#34d399">✓ A+/A setups are auto-placing now. B+/B/C setups will send a confirm prompt before any order fires.</div>${setupCards}<div style="margin-top:16px;font-size:11px;color:#2a2a42;text-align:center">Executing per your settings · Confirm on GatesFX platform · Faith · Excellence · Impact</div></div>`;
    await sendEmail("KIH Morning Deep Scan — executing now", reportHtml);

    // 5. POST the setups to the execution leg (internal Netlify call — no egress issue).
    let origin;
    try { origin = new URL(req.url).origin; } catch { origin = null; }
    if (!origin) origin = ENV.URL || ENV.DEPLOY_PRIME_URL || "https://kih-market-scanner.netlify.app";
    const execRes = await fetch(`${origin}/.netlify/functions/execute`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ setups: found.setups })
    });
    const execJson = await execRes.json();

    // 6. Mark this report processed so it never re-fires.
    processed.push(hash);
    if (processed.length > 200) processed = processed.slice(-200);
    await store.setJSON("processed-reports", processed);

    return json({ ok: true, status: "emailed-and-executed", hash, count: found.setups.length, execution: execJson });
  } catch (e) {
    return json({ ok: false, error: e.message }, 500);
  }
};

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json" } });
}

// Default export = the scheduled weekday run. Weekend runs are separate wrapper
// functions (exec-weekend-crypto, exec-sunday-reopen) that call runExecutor.
// Run a few minutes after the routine drafts its report (7:00 AM CST → 7:30 check).
export default async (req) => runExecutor(req);

export const config = {
  schedule: "30 13 * * 1-5"  // 13:30 UTC = 7:30 AM CST (gives the 7:00 routine 30 min to finish). ⏰ Winter (CST): change to "30 14 * * 1-5"
};
