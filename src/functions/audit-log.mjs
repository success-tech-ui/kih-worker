import { getStore } from "../shims/blobs-kv-shim.mjs";

import { ENV } from "../shims/env.mjs";

const CFG = {
  get SHEET_ID() { return ENV.AUDIT_SHEET_ID; },
};
// ============================================================
// KIH Durable Audit Log
// Fix #6: Mirror every trade close to Google Sheets so the journal
// survives Netlify Blobs rotation, project migration, or store wipe.
//
// Google Sheets is free (included in every Google account) and the
// Sheets API is free with no per-row cost. You need the same Google
// OAuth credentials already used by read-draft-execute.mjs:
//   GOOGLE_CLIENT_ID
//   GOOGLE_CLIENT_SECRET
//   GOOGLE_REFRESH_TOKEN
//   AUDIT_SHEET_ID   — the ID from your Google Sheet URL
//                      (docs.google.com/spreadsheets/d/<ID>/edit)
//
// HOW TO SET UP (one time):
//   1. Create a new Google Sheet.
//   2. Copy its ID from the URL into AUDIT_SHEET_ID.
//   3. Make sure the Google OAuth refresh token has the
//      "spreadsheets" scope (https://www.googleapis.com/auth/spreadsheets).
//      If your current token doesn't have it, re-authorise with the
//      scope added — client ID and secret stay the same.
//   4. The first call will create a "Trades" tab with headers automatically.
//
// EXPORTED API:
//   appendTradeToSheet(trade)       — call after every trade close/fill
//   appendScanResultToSheet(scan)   — call after every scan (optional summary row)
//   initSheetHeaders()              — call once to set up the header row
// ============================================================

const TRADES_TAB = "Trades";
const SCANS_TAB  = "Scans";

// ---- Google OAuth token ----
async function getGoogleToken() {
  const id      = ENV.GOOGLE_CLIENT_ID;
  const secret  = ENV.GOOGLE_CLIENT_SECRET;
  const refresh = ENV.GOOGLE_REFRESH_TOKEN;
  if (!id || !secret || !refresh) throw new Error("Missing Google OAuth env vars");

  const r = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: id, client_secret: secret,
      refresh_token: refresh, grant_type: "refresh_token" }),
  });
  const j = await r.json();
  if (!j.access_token) throw new Error("Google token refresh failed: " + JSON.stringify(j).slice(0, 200));
  return j.access_token;
}

async function sheetsRequest(token, method, path, body) {
  const r = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${CFG.SHEET_ID}${path}`, {
    method,
    headers: { "Authorization": `Bearer ${token}`, "Content-Type": "application/json" },
    ...(body ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(10000),
  });
  if (!r.ok) {
    const text = await r.text().catch(() => "");
    throw new Error(`Sheets API ${r.status}: ${text.slice(0, 200)}`);
  }
  return r.json();
}

// ---- Ensure the header row exists ----
const TRADE_HEADERS = [
  "Date", "Symbol", "Direction", "Grade", "Entry", "StopLoss", "TakeProfit",
  "Size", "RiskPct", "PnL", "PnL_R", "Status", "DurationHours",
  "Account", "SetupType", "Confluence", "DataSrc", "ClosedAt", "Notes"
];

const SCAN_HEADERS = [
  "DateTime", "Session", "AssetsScanned", "APlusCount", "ACount", "BPlusCount",
  "TopSymbol", "TopGrade", "TopDirection", "MacroDXY", "MacroYield", "MacroRegime",
  "DataProviders"
];

export async function initSheetHeaders() {
  if (!CFG.SHEET_ID) { console.warn("[audit-log] AUDIT_SHEET_ID not set — skipping"); return; }
  try {
    const token = await getGoogleToken();
    // Get existing sheets
    const meta = await sheetsRequest(token, "GET", "", null);
    const sheets = meta.sheets?.map(s => s.properties?.title) || [];

    // Create Trades tab if missing
    if (!sheets.includes(TRADES_TAB)) {
      await sheetsRequest(token, "POST", ":batchUpdate", {
        requests: [{ addSheet: { properties: { title: TRADES_TAB } } }]
      });
      await sheetsRequest(token, "PUT",
        `/values/${encodeURIComponent(TRADES_TAB + "!A1")}?valueInputOption=RAW`,
        { values: [TRADE_HEADERS] }
      );
      console.log("[audit-log] Created Trades sheet with headers");
    }

    // Create Scans tab if missing
    if (!sheets.includes(SCANS_TAB)) {
      await sheetsRequest(token, "POST", ":batchUpdate", {
        requests: [{ addSheet: { properties: { title: SCANS_TAB } } }]
      });
      await sheetsRequest(token, "PUT",
        `/values/${encodeURIComponent(SCANS_TAB + "!A1")}?valueInputOption=RAW`,
        { values: [SCAN_HEADERS] }
      );
      console.log("[audit-log] Created Scans sheet with headers");
    }
  } catch (e) {
    console.error("[audit-log] initSheetHeaders failed:", e.message);
  }
}

// ---- Append a completed trade ----
// Call this every time a trade closes. The `trade` object should match
// what recordTradeMeta() writes to Netlify Blobs.
export async function appendTradeToSheet(trade) {
  if (!CFG.SHEET_ID) {
    console.warn("[audit-log] AUDIT_SHEET_ID not set — trade not mirrored to Sheets");
    return false;
  }
  try {
    const token = await getGoogleToken();
    const row = [
      trade.date || new Date().toISOString().slice(0, 10),
      trade.symbol || "",
      trade.direction || "",
      trade.grade || "",
      trade.entry ?? "",
      trade.stopLoss ?? "",
      trade.takeProfit ?? "",
      trade.size ?? "",
      trade.riskPct ?? "",
      trade.pnl != null ? trade.pnl.toFixed(2) : "",
      trade.pnlR != null ? trade.pnlR.toFixed(2) : "",       // P&L in R multiples
      trade.status || "closed",
      trade.durationHours != null ? trade.durationHours.toFixed(1) : "",
      trade.accountKey || trade.account || "",
      trade.setup || trade.setupType || "7-agent",
      trade.confluenceScore ?? "",
      trade.dataSrc || trade.src || "",
      trade.closedAt || new Date().toISOString(),
      trade.notes || "",
    ];
    await sheetsRequest(token, "POST",
      `/values/${encodeURIComponent(TRADES_TAB + "!A1")}:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`,
      { values: [row] }
    );
    console.log(`[audit-log] Trade ${trade.symbol} ${trade.direction} appended to Sheets`);
    return true;
  } catch (e) {
    console.error("[audit-log] appendTradeToSheet failed:", e.message);
    return false;
  }
}

// ---- Append a scan summary row (optional — gives a historical scan log) ----
export async function appendScanResultToSheet(scan) {
  if (!CFG.SHEET_ID) return false;
  try {
    const token = await getGoogleToken();
    const graded = (scan.setups || []).filter(s => !s.unavailable);
    const top = graded[0];
    const providers = [...new Set(graded.map(s => s.src).filter(Boolean))].join(", ");
    const row = [
      new Date().toISOString(),
      scan.session || scan.label || "",
      graded.length,
      graded.filter(s => s.grade === "A+").length,
      graded.filter(s => s.grade === "A").length,
      graded.filter(s => s.grade === "B+").length,
      top?.symbol || "",
      top?.grade || "",
      top?.direction || "",
      scan.macro?.dxy ?? "",
      scan.macro?.yield ?? "",
      scan.macro?.macroRegime || "",
      providers,
    ];
    await sheetsRequest(token, "POST",
      `/values/${encodeURIComponent(SCANS_TAB + "!A1")}:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`,
      { values: [row] }
    );
    return true;
  } catch (e) {
    console.error("[audit-log] appendScanResultToSheet failed:", e.message);
    return false;
  }
}

// ============================================================
// RECOVERY: export all Netlify Blobs journal entries to Sheets
// Call via: GET /.netlify/functions/audit-log?action=sync
// Use this once after setup, or after any Blobs restore.
// ============================================================
export async function syncBlobsToSheets() {
  try {
    const store = getStore("kih-trades");
    const journal = await store.get("trade-journal", { type: "json" }) || [];
    const closed = journal.filter(t => t.status === "closed");
    if (!closed.length) return { ok: true, synced: 0 };

    let synced = 0;
    for (const trade of closed) {
      const ok = await appendTradeToSheet(trade);
      if (ok) synced++;
      await new Promise(r => setTimeout(r, 300)); // rate limit: ~3 rows/sec
    }
    return { ok: true, synced, total: closed.length };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

// Netlify function handler
export default async (req) => {
  const url = new URL(req.url);
  const action = url.searchParams.get("action");

  if (action === "init") {
    await initSheetHeaders();
    return new Response(JSON.stringify({ ok: true, action: "init" }), {
      headers: { "Content-Type": "application/json" }
    });
  }

  if (action === "sync") {
    const result = await syncBlobsToSheets();
    return new Response(JSON.stringify(result), {
      headers: { "Content-Type": "application/json" }
    });
  }

  return new Response(JSON.stringify({ ok: false, error: "use ?action=init or ?action=sync" }), {
    status: 400, headers: { "Content-Type": "application/json" }
  });
};
