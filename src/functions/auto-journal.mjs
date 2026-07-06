// ============================================================
// KIH Auto-Journal — scheduled daily after market close.
//
// Pulls CLOSED ROUND-TRIPS from TradeLocker (paired by positionId —
// see lib/_tradelocker.mjs), matches each to its grade from the
// execution metadata, appends to the journal store, and emails a
// professional daily summary: 6-KPI bar, per-fill table with session/
// exit-type/R/hold-time, a short Claude narrative, and a rule-
// compliance check.
//
// Schedule: 23:00 UTC = 5:00 PM CST (after NY close). Mon-Fri.
// ============================================================
import { fetchClosedTrades } from "./lib/_tradelocker.mjs";
import { sendEmail } from "./lib/_notify.mjs";
import { basicStats, gradeAccuracy } from "./lib/_stats.mjs";
import { buildDailyCoachSummary, fmtCoachBlock } from "./lib/_trade-coach.mjs";

import { getStore } from "../shims/blobs-kv-shim.mjs";
const STORE = "kih-trades";
const CLAUDE_MODEL = "claude-sonnet-4-6";
const CLAUDE_URL = "https://api.anthropic.com/v1/messages";

async function blobStore() {
  return getStore(STORE);
}

function today() { return new Date().toISOString().slice(0, 10); }
function normSymbol(s) { return String(s || "").replace(/[\/\s_]/g, "").toUpperCase(); }

// Load the running journal (array of round-trip rows).
async function loadJournal(store) {
  try { return (await store.get("journal", { type: "json" })) || []; }
  catch { return []; }
}

// Match a closed round-trip to its placed-metadata (grade/setup) by
// symbol+date. Uses the SAME normalization recordTradeMeta() writes with
// (lib/_exec-guardrails.mjs) — symbol stripped of slashes/spaces, uppercased
// — instead of the instrument-id-based key the old code used, which could
// never match and silently sent every fill out as "manual/unmatched".
async function matchMeta(store, dateStr, symbol, direction) {
  try {
    const norm = normSymbol(symbol);
    const m = await store.get(`meta:${dateStr}:${norm}`, { type: "json" });
    if (m && (m.direction === direction || !direction)) return m;
  } catch {}
  return null;
}

// ---- Claude daily narrative ----
// Fed pre-computed stats, not raw rows — same philosophy as the weekly
// report. 2-3 sentences, specific, no generic coaching filler.
async function dailyNarrative(dateStr, added, stats, accuracy) {
  if (!added.length) return null;
  const compact = added.map(r => ({
    symbol: r.symbol, direction: r.direction, grade: r.grade, session: r.session,
    exitType: r.exitType, pnl: r.pnl, r: r.r, holdMin: r.holdMin, matched: r.matched,
  }));
  const prompt = `You are a trading coach writing a 2-3 sentence daily journal note. Be specific — name the actual session, grade, and exit type from the data. No generic praise like "good day". Reference real patterns (e.g. revenge trades, session clustering, grade vs outcome mismatch) only if the data actually shows them.

DATE: ${dateStr}
TRADES TODAY: ${JSON.stringify(compact)}
DAY STATS: winRate=${stats.winRate}% expectancy=${stats.expectancyR}R avgR=${stats.avgR}
GRADE ACCURACY TODAY: ${JSON.stringify(accuracy)}

Return ONLY the 2-3 sentence note as plain text. No markdown, no preamble.`;

  try {
    const res = await fetch(CLAUDE_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json", "anthropic-version": "2023-06-01" },
      body: JSON.stringify({ model: CLAUDE_MODEL, max_tokens: 300, messages: [{ role: "user", content: prompt }] }),
    });
    if (!res.ok) throw new Error(`Claude API ${res.status}`);
    const data = await res.json();
    return (data.content || []).map(b => b.text || "").join("").trim() || null;
  } catch {
    return null;
  }
}

// ---- Rule compliance checks ----
function ruleCompliance(added) {
  const ungraded = added.filter(r => !r.grade || r.grade === "—" || r.grade === "manual/unmatched");
  const unmatchedFills = added.filter(r => !r.matched);
  const outsideHours = added.filter(r => r.session === "Asian" && !/BTC|ETH|SOL|XRP/i.test(r.symbol || ""));
  return {
    allGraded: ungraded.length === 0,
    ungradedCount: ungraded.length,
    allMatched: unmatchedFills.length === 0,
    unmatchedCount: unmatchedFills.length,
    anyOutsideHours: outsideHours.length > 0,
    outsideHoursCount: outsideHours.length,
  };
}

export async function runAutoJournal(sendEmailFlag = true) {
  const dateStr = today();
  try {
    const store = await blobStore();
    const now = Date.now();
    const dayAgo = now - 24 * 60 * 60 * 1000;

    // Journal EVERY configured account, tagging each round-trip with its account.
    const { listAccountKeys, getAccountConfig } = await import("./lib/_accounts.mjs");
    let keys = [];
    try { keys = listAccountKeys().filter(k => { try { getAccountConfig(k); return true; } catch { return false; } }); } catch {}
    if (!keys.length) keys = [undefined]; // legacy single-account fallback

    const journal = await loadJournal(store);
    const existingKeys = new Set(journal.map(r => r._key));
    const added = [];
    const perAccount = [];
    let balanceMeta = {};
    try { balanceMeta = (await store.get("balance-track", { type: "json" })) || {}; } catch {}

    for (const acctKey of keys) {
      let result;
      try { result = await fetchClosedTrades(dayAgo, now, acctKey); }
      catch (e) { perAccount.push({ accountKey: acctKey || "DEFAULT", error: e.message }); continue; }

      const label = result.accountKey || acctKey || "DEFAULT";
      const accountType = /LIVE/i.test(label) ? "live" : "demo";
      // Only journal round-trips that actually CLOSED today (exit date, or
      // entry date for still-unmatched/open positions).
      const trips = (result.trips || []).filter(t => (t.date || "") === dateStr);

      for (const t of trips) {
        const key = `${label}:${t.positionId}`; // account-scoped dedup key
        if (existingKeys.has(key)) continue;
        const meta = await matchMeta(store, dateStr, t.symbol, t.direction);
        const row = {
          _key: key,
          date: dateStr,
          account: label,
          accountType,
          symbol: t.symbol, direction: t.direction,
          entry: t.entry, exit: t.exit,
          stopLoss: t.stopLoss, takeProfit: t.takeProfit,
          qty: t.qty,
          setup: meta?.setup || "manual/unmatched",
          grade: meta?.grade || "—",
          confluenceScore: meta?.confluenceScore ?? null,
          actionability: meta?.actionability ?? null,
          topReasons: meta?.topReasons || null,
          pnl: t.pnl, r: t.r, exitType: t.exitType,
          session: t.session, holdMin: t.holdMin,
          entryAt: t.entryAt, exitAt: t.exitAt,
          matched: t.matched,
          source: meta ? "system" : "manual",
        };
        journal.push(row); added.push(row);
      }

      // Per-account balance delta P&L (broker-accurate dollar figure).
      const bKey = `bal:${label}`;
      const prev = balanceMeta[bKey] != null ? balanceMeta[bKey] : result.balance;
      const dayPnl = +(result.balance - prev).toFixed(2);
      balanceMeta[bKey] = result.balance;
      perAccount.push({ accountKey: label, accountType, balance: result.balance, dayPnl, trips: trips.length });

      // Append today's balance snapshot to this account's daily history, used
      // by the weekly journal to render a real equity-curve sparkline
      // (instead of inventing one from a single before/after balance).
      // Capped to the most recent 60 entries — plenty for weekly/monthly use.
      try {
        const histKey = `balance-history:${label}`;
        const hist = (await store.get(histKey, { type: "json" }).catch(() => [])) || [];
        const filtered = hist.filter(h => h.date !== dateStr);
        filtered.push({ date: dateStr, balance: result.balance });
        await store.setJSON(histKey, filtered.slice(-60));
      } catch {}
    }

    balanceMeta.lastDate = dateStr;
    await store.setJSON("balance-track", balanceMeta);
    if (added.length) await store.setJSON("journal", journal);

    const currentBalance = perAccount.reduce((a, p) => a + (p.balance || 0), 0);
    const dayPnlBalance = perAccount.reduce((a, p) => a + (p.dayPnl || 0), 0);

    // Split demo vs live P&L (balance-based) per spec's "Day P&L $ — demo and
    // live split, not combined".
    const liveAcct = perAccount.filter(p => p.accountType === "live");
    const demoAcct = perAccount.filter(p => p.accountType === "demo");
    const liveDayPnl = +liveAcct.reduce((a, p) => a + (p.dayPnl || 0), 0).toFixed(2);
    const demoDayPnl = +demoAcct.reduce((a, p) => a + (p.dayPnl || 0), 0).toFixed(2);

    // KPIs from the round-trip math (R-based, independent of balance deltas).
    const stats = basicStats(added);
    const accuracy = gradeAccuracy(added);
    const compliance = ruleCompliance(added);
    const coach = buildDailyCoachSummary(added);
    const narrative = await dailyNarrative(dateStr, added, stats, accuracy);

    const n = journal.length;

    const subject = `📒 KIH Journal — ${added.length} trade${added.length === 1 ? "" : "s"} today · ${stats.winRate || 0}% WR · balance $${currentBalance.toFixed(2)}`;
    const html = journalEmail(dateStr, added, {
      n, currentBalance, dayPnlBalance, liveDayPnl, demoDayPnl,
      stats, accuracy, compliance, coach, narrative, perAccount,
    });
    const emailSent = sendEmailFlag ? await sendEmail(subject, html) : false;

    return {
      ok: true, added: added.length, total: n, balance: currentBalance,
      dayPnl: dayPnlBalance, liveDayPnl, demoDayPnl, stats, accuracy, compliance, coach, narrative, perAccount,
      emailSent,
    };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

// ---- HTML email ----

const GRADE_COLORS = { "A+": "#10b981", "A": "#34d399", "B+": "#f59e0b", "B": "#fb7185", "C": "#7c8fa3", "—": "#566070" };
const EXIT_BADGE = {
  tp: { label: "TP Hit ✅", color: "#34d399" },
  sl: { label: "SL Hit ❌", color: "#f87171" },
  manual: { label: "Manual ⚠️", color: "#fbbf24" },
  unmatched: { label: "Unmatched ⚠️", color: "#7c8fa3" },
};

function fmtTime(iso) {
  if (!iso) return "—";
  const d = new Date(iso);
  return d.toISOString().slice(11, 16) + "Z";
}

function journalEmail(dateStr, added, stats0) {
  const { currentBalance, liveDayPnl, demoDayPnl, stats, accuracy, compliance, coach, narrative, perAccount } = stats0;

  // ---- Per-fill table rows ----
  const rows = added.length ? added.map(r => {
    const exitBadge = EXIT_BADGE[r.exitType] || EXIT_BADGE.manual;
    const pnlColor = r.pnl == null ? "#7c8fa3" : r.pnl >= 0 ? "#34d399" : "#f87171";
    const pnlStr = r.pnl == null ? "—" : `${r.pnl >= 0 ? "+" : ""}$${r.pnl}`;
    const rStr = r.r == null ? "—" : `${r.r >= 0 ? "+" : ""}${r.r}R`;
    const gradeColor = GRADE_COLORS[r.grade] || GRADE_COLORS["—"];
    return `
    <tr${!r.matched ? ' style="background:rgba(124,143,163,.06)"' : ""}>
      <td style="padding:6px;border-bottom:1px solid #2a2a42;color:#7c8fa3;font-size:.78rem">${fmtTime(r.entryAt)}</td>
      <td style="padding:6px;border-bottom:1px solid #2a2a42;font-weight:600">${r.symbol}</td>
      <td style="padding:6px;border-bottom:1px solid #2a2a42;color:${r.direction === "Long" ? "#06b6d4" : "#c084fc"}">${r.direction}</td>
      <td style="padding:6px;border-bottom:1px solid #2a2a42;text-align:center">
        <span style="background:${gradeColor};color:#09090f;padding:1px 8px;border-radius:10px;font-size:.72rem;font-weight:700">${r.grade}</span>
      </td>
      <td style="padding:6px;border-bottom:1px solid #2a2a42;color:#7c8fa3;font-size:.78rem">${r.session}</td>
      <td style="padding:6px;border-bottom:1px solid #2a2a42;text-align:right;font-family:monospace">${r.entry ?? "—"}</td>
      <td style="padding:6px;border-bottom:1px solid #2a2a42;text-align:right;font-family:monospace">${r.exit ?? "—"}</td>
      <td style="padding:6px;border-bottom:1px solid #2a2a42;text-align:center;color:${exitBadge.color};font-size:.76rem">${exitBadge.label}</td>
      <td style="padding:6px;border-bottom:1px solid #2a2a42;text-align:right;color:${pnlColor};font-weight:700">${pnlStr}</td>
      <td style="padding:6px;border-bottom:1px solid #2a2a42;text-align:right;color:${pnlColor}">${rStr}</td>
      <td style="padding:6px;border-bottom:1px solid #2a2a42;text-align:right;color:#7c8fa3;font-size:.78rem">${r.holdMin != null ? r.holdMin + "m" : "—"}</td>
    </tr>`;
  }).join("") : `<tr><td colspan="11" style="padding:14px;color:#7c8fa3;text-align:center">No round-trips closed today.</td></tr>`;

  // ---- Per-account balance table ----
  const acctRows = (perAccount || []).filter(p => !p.error).map(p => {
    const c = (p.dayPnl || 0) >= 0 ? "#34d399" : "#f87171";
    const live = p.accountType === "live";
    return `<tr>
      <td style="padding:5px 8px;color:#f1f5f9">${p.accountKey} ${live ? '<span style="color:#fbbf24;font-size:10px">●LIVE</span>' : '<span style="color:#7c8fa3;font-size:10px">demo</span>'}</td>
      <td style="padding:5px 8px;text-align:right;color:#b0bdcc">$${(p.balance || 0).toFixed(2)}</td>
      <td style="padding:5px 8px;text-align:right;color:${c}">${(p.dayPnl || 0) >= 0 ? "+" : ""}${(p.dayPnl || 0).toFixed(2)}</td>
      <td style="padding:5px 8px;text-align:right;color:#7c8fa3">${p.trips}</td>
    </tr>`;
  }).join("");

  // ---- Grade accuracy row ----
  const accRows = accuracy.map(a => {
    const c = a.winRate >= 60 ? "#34d399" : a.winRate >= 40 ? "#fbbf24" : "#f87171";
    return `<tr>
      <td style="padding:4px 8px"><span style="background:${GRADE_COLORS[a.grade] || "#566070"};color:#09090f;padding:1px 8px;border-radius:10px;font-size:.72rem;font-weight:700">${a.grade}</span></td>
      <td style="padding:4px 8px;text-align:right;color:${c};font-weight:700">${a.winRate}%</td>
      <td style="padding:4px 8px;text-align:right;color:#7c8fa3">${a.wins}/${a.trades}</td>
    </tr>`;
  }).join("");

  const pnlColorLive = liveDayPnl >= 0 ? "#34d399" : "#f87171";
  const pnlColorDemo = demoDayPnl >= 0 ? "#34d399" : "#f87171";
  const expColor = stats.expectancyR >= 0 ? "#34d399" : "#f87171";

  const largestWinner = stats.largestWinner
    ? `${stats.largestWinner.symbol} +$${stats.largestWinner.pnl} (+${stats.largestWinner.r}R)` : "—";
  const largestLoser = stats.largestLoser
    ? `${stats.largestLoser.symbol} $${stats.largestLoser.pnl} (${stats.largestLoser.r}R)` : "—";

  // ---- Compliance section ----
  const complianceRows = [
    { ok: compliance.allGraded, text: compliance.allGraded ? "Every trade had a grade logged" : `${compliance.ungradedCount} trade(s) missing a grade — manual/unmatched entries` },
    { ok: compliance.allMatched, text: compliance.allMatched ? "All fills matched into round-trips cleanly" : `${compliance.unmatchedCount} fill(s) unmatched — check open positions or the fetch window` },
    { ok: !compliance.anyOutsideHours, text: !compliance.anyOutsideHours ? "No trades taken outside active sessions" : `${compliance.outsideHoursCount} trade(s) taken in the Asian session on a non-crypto symbol — confirm this was intentional` },
  ];
  const complianceHtml = complianceRows.map(c => `
    <div style="display:flex;gap:8px;align-items:flex-start;padding:6px 0;font-size:.82rem">
      <span style="color:${c.ok ? "#34d399" : "#fbbf24"};flex-shrink:0">${c.ok ? "✅" : "⚠️"}</span>
      <span style="color:#f1f5f9">${c.text}</span>
    </div>`).join("");

  return `
  <div style="max-width:680px;margin:0 auto;font-family:Arial,sans-serif;background:#09090f;color:#f1f5f9;padding:24px;border-radius:12px">
    <div style="text-align:center;border-bottom:1px solid #2a2a42;padding-bottom:14px">
      <div style="color:#fbbf24;font-weight:700;letter-spacing:2px;font-size:12px">KINGDOM IMPACT HOLDINGS</div>
      <div style="font-size:20px;font-weight:800;margin-top:4px">Daily Journal — ${dateStr}</div>
    </div>

    <!-- 6-KPI top bar -->
    <div style="display:flex;gap:8px;margin:16px 0;flex-wrap:wrap">
      <div style="flex:1;min-width:95px;background:#0f0f1a;border-radius:8px;padding:10px;text-align:center">
        <div style="color:#7c8fa3;font-size:9px;letter-spacing:.6px;text-transform:uppercase">Live P&L</div>
        <div style="font-size:16px;font-weight:800;color:${pnlColorLive}">${liveDayPnl >= 0 ? "+" : ""}$${liveDayPnl}</div>
      </div>
      <div style="flex:1;min-width:95px;background:#0f0f1a;border-radius:8px;padding:10px;text-align:center">
        <div style="color:#7c8fa3;font-size:9px;letter-spacing:.6px;text-transform:uppercase">Demo P&L</div>
        <div style="font-size:16px;font-weight:800;color:${pnlColorDemo}">${demoDayPnl >= 0 ? "+" : ""}$${demoDayPnl}</div>
      </div>
      <div style="flex:1;min-width:95px;background:#0f0f1a;border-radius:8px;padding:10px;text-align:center">
        <div style="color:#7c8fa3;font-size:9px;letter-spacing:.6px;text-transform:uppercase">Win Rate</div>
        <div style="font-size:16px;font-weight:800;color:#f1f5f9">${stats.winRate}%</div>
      </div>
      <div style="flex:1;min-width:95px;background:#0f0f1a;border-radius:8px;padding:10px;text-align:center">
        <div style="color:#7c8fa3;font-size:9px;letter-spacing:.6px;text-transform:uppercase">Avg R</div>
        <div style="font-size:16px;font-weight:800;color:#f1f5f9">${stats.avgR >= 0 ? "+" : ""}${stats.avgR}R</div>
      </div>
      <div style="flex:1;min-width:95px;background:#0f0f1a;border-radius:8px;padding:10px;text-align:center">
        <div style="color:#7c8fa3;font-size:9px;letter-spacing:.6px;text-transform:uppercase">Expectancy</div>
        <div style="font-size:16px;font-weight:800;color:${expColor}">${stats.expectancyR >= 0 ? "+" : ""}${stats.expectancyR}R</div>
      </div>
    </div>
    <div style="display:flex;gap:8px;margin-bottom:16px;flex-wrap:wrap">
      <div style="flex:1;min-width:200px;background:#0a1f14;border:1px solid #1a3a28;border-radius:8px;padding:10px">
        <div style="color:#7c8fa3;font-size:9px;letter-spacing:.6px;text-transform:uppercase">Largest Winner</div>
        <div style="font-size:13px;color:#34d399;font-weight:700;margin-top:2px">${largestWinner}</div>
      </div>
      <div style="flex:1;min-width:200px;background:#1f0a0a;border:1px solid #3a1a1a;border-radius:8px;padding:10px">
        <div style="color:#7c8fa3;font-size:9px;letter-spacing:.6px;text-transform:uppercase">Largest Loser</div>
        <div style="font-size:13px;color:#f87171;font-weight:700;margin-top:2px">${largestLoser}</div>
      </div>
    </div>

    ${acctRows ? `<h3 style="color:#fbbf24;font-size:14px;margin:16px 0 6px">By account — demo vs live</h3>
    <table style="width:100%;border-collapse:collapse;font-family:monospace;font-size:13px">
      <tr style="color:#7c8fa3;font-size:11px"><td style="padding:5px 8px">ACCOUNT</td><td style="padding:5px 8px;text-align:right">BALANCE</td><td style="padding:5px 8px;text-align:right">DAY P&L</td><td style="padding:5px 8px;text-align:right">TRADES</td></tr>
      ${acctRows}
    </table>` : ""}

    <h3 style="color:#fbbf24;font-size:14px;margin:18px 0 6px">Today's round-trips</h3>
    <table style="width:100%;border-collapse:collapse;font-family:monospace;font-size:12px">
      <tr style="color:#7c8fa3;font-size:10px">
        <td style="padding:6px">TIME</td><td style="padding:6px">SYM</td><td style="padding:6px">DIR</td>
        <td style="padding:6px;text-align:center">GRD</td><td style="padding:6px">SESSION</td>
        <td style="padding:6px;text-align:right">ENTRY</td><td style="padding:6px;text-align:right">EXIT</td>
        <td style="padding:6px;text-align:center">EXIT TYPE</td><td style="padding:6px;text-align:right">P&L</td>
        <td style="padding:6px;text-align:right">R</td><td style="padding:6px;text-align:right">HOLD</td>
      </tr>
      ${rows}
    </table>

    ${narrative ? `<div style="background:rgba(245,158,11,.07);border:1px solid rgba(245,158,11,.25);border-radius:10px;padding:14px;margin-top:18px">
      <div style="color:#fbbf24;font-size:10px;font-weight:700;letter-spacing:1px;text-transform:uppercase;margin-bottom:6px">CLAUDE'S NOTE</div>
      <p style="color:#f1f5f9;font-size:.87rem;line-height:1.6;margin:0">${narrative}</p>
    </div>` : ""}

    ${accRows ? `<h3 style="color:#fbbf24;font-size:14px;margin:18px 0 6px">Grade accuracy today</h3>
    <table style="width:100%;border-collapse:collapse;font-family:monospace;font-size:13px">
      <tr style="color:#7c8fa3;font-size:11px"><td style="padding:4px 8px">GRADE</td><td style="padding:4px 8px;text-align:right">WIN RATE</td><td style="padding:4px 8px;text-align:right">RECORD</td></tr>
      ${accRows}
    </table>` : ""}

    <h3 style="color:#fbbf24;font-size:14px;margin:18px 0 8px">Rule compliance</h3>
    ${complianceHtml}

    ${coach ? fmtCoachBlock(coach) : ""}

    <p style="color:#566070;font-size:11px;margin-top:18px;text-align:center">
      P&L per trade is computed from matched entry→exit fills (positionId pairing). Account P&L is the broker's own balance delta. ${stats0.n} total round-trips logged historically.
    </p>
  </div>`;
}

export default async (req) => {
  // Manual "Preview Today" clicks from the control panel POST { email:false }
  // to skip sending mail; real Netlify Clockwork scheduled ticks POST a body
  // containing `next_run` instead (see monthly-journal.mjs for the same
  // distinction) and should always email regardless. Any other call shape
  // (including a bare GET) defaults to sending, matching the previous
  // always-email behavior of this function.
  let sendEmailFlag = true;
  if (req && req.method === "POST") {
    try {
      const body = await req.json();
      if (!Object.prototype.hasOwnProperty.call(body, "next_run") && typeof body.email === "boolean") {
        sendEmailFlag = body.email;
      }
    } catch {}
  }
  const res = await runAutoJournal(sendEmailFlag);
  return new Response(JSON.stringify(res), {
    status: res.ok ? 200 : 500, headers: { "Content-Type": "application/json" }
  });
};

export const config = {
  schedule: "0 23 * * *"  // 23:00 UTC = 5PM CST, EVERY day (covers weekend crypto + Sunday reopen too). ⏰ Winter (CST): "0 0 * * *" (midnight UTC)
};
