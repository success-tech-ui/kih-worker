// ============================================================
// KIH Monthly Rollup — new function.
//
// Runs the first Friday of each month (self-guarded in code — see
// isFirstFridayOfMonth below — because standard cron's day-of-month and
// day-of-week fields are OR'd, not AND'd, so "1-7 * 5" alone would also
// fire on every other Friday of the month on most cron engines).
//
// What it does:
//  1. Pulls this month's and LAST month's round-trip rows from the journal.
//  2. Computes monthly P&L (live only), win rate vs last month, which setup
//     type earned the most R, which session was most profitable, and a
//     grade-accuracy trend across the ISO weeks inside this month.
//  3. Claude compares this month vs last month and writes ONE coaching
//     paragraph grounded in the numbers above.
//  4. Emails the rollup via Resend.
//
// Endpoints:
//   GET  /.netlify/functions/monthly-journal                    (trigger manually — runs regardless of date)
//   GET  /.netlify/functions/monthly-journal?month=2026-06       (specific month, YYYY-MM)
//   POST { month, email }                                        (from UI button)
//
// Schedule: every Friday 22:30 UTC; no-ops unless it's the first Friday of
// the month (see isFirstFridayOfMonth). 22:30 (not 22:00) so it lands after
// that same day's weekly-journal run when the first Friday is also a normal
// week-end Friday.
// ============================================================

import { sendEmail } from "./lib/_notify.mjs";
import { getStore } from "../shims/blobs-kv-shim.mjs";
import {
  basicStats, gradeCalibration, sessionBreakdown, symbolBreakdown,
  setupBreakdown, streaks, maxDrawdownDay, sparkline, gradeAccuracy,
} from "./lib/_stats.mjs";

const STORE_NAME = "kih-trades";
const CLAUDE_MODEL = "claude-sonnet-4-6";
const CLAUDE_URL = "https://api.anthropic.com/v1/messages";

async function blobStore() {
  return getStore(STORE_NAME);
}

// ---- date helpers ----

function monthStr(date = new Date()) {
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, "0")}`;
}

function monthRange(monthString) {
  const [year, mo] = monthString.split("-").map(Number);
  const start = new Date(Date.UTC(year, mo - 1, 1));
  const end = new Date(Date.UTC(year, mo, 0)); // last day of month
  return { start: start.toISOString().slice(0, 10), end: end.toISOString().slice(0, 10) };
}

function prevMonthStr(monthString) {
  const [year, mo] = monthString.split("-").map(Number);
  const d = new Date(Date.UTC(year, mo - 2, 1)); // mo-1 (0-indexed) - 1
  return monthStr(d);
}

function isFirstFridayOfMonth(date = new Date()) {
  return date.getUTCDay() === 5 && date.getUTCDate() <= 7;
}

function isoWeekOf(dateStr) {
  const d = new Date(dateStr + "T00:00:00Z");
  const dd = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  const day = dd.getUTCDay() || 7;
  dd.setUTCDate(dd.getUTCDate() + 4 - day);
  const yearStart = new Date(Date.UTC(dd.getUTCFullYear(), 0, 1));
  const weekNum = Math.ceil((((dd - yearStart) / 86400000) + 1) / 7);
  return `${dd.getUTCFullYear()}-W${String(weekNum).padStart(2, "0")}`;
}

// ---- load journal rows for a month ----

async function loadMonthEntries(store, monthString) {
  let journal = [];
  try { journal = (await store.get("journal", { type: "json" })) || []; } catch {}
  const { start, end } = monthRange(monthString);
  return journal
    .filter(r => r.date >= start && r.date <= end)
    .sort((a, b) => (a.entryAt || a.date || "").localeCompare(b.entryAt || b.date || ""));
}

// ---- grade-accuracy trend across the ISO weeks inside this month ----
// "is it improving week over week" — computed directly from the journal
// rows rather than depending on any persisted weekly-journal output (the
// weekly function only emails its results, it doesn't store them).
function weekOverWeekTrend(entries) {
  const byWeek = {};
  for (const r of entries) {
    if (!r.matched || r.pnl == null) continue;
    const wk = isoWeekOf(r.date);
    if (!byWeek[wk]) byWeek[wk] = { week: wk, trades: 0, wins: 0 };
    byWeek[wk].trades++;
    if (r.pnl > 0) byWeek[wk].wins++;
  }
  return Object.values(byWeek)
    .map(w => ({ week: w.week, trades: w.trades, winRate: +(w.wins / w.trades * 100).toFixed(0) }))
    .sort((a, b) => a.week.localeCompare(b.week));
}

// ---- equity curve for the month per account ----
async function loadMonthEquity(store, monthString, accountKeys) {
  const { start, end } = monthRange(monthString);
  const curves = {};
  for (const key of accountKeys) {
    try {
      const hist = (await store.get(`balance-history:${key}`, { type: "json" })) || [];
      const inMonth = hist.filter(h => h.date >= start && h.date <= end).sort((a, b) => a.date.localeCompare(b.date));
      if (inMonth.length) curves[key] = inMonth;
    } catch {}
  }
  return curves;
}

// ---- Claude month-over-month coaching paragraph ----

async function analyseWithClaude(monthString, prevMonthString, thisStats, prevStats, comparison) {
  const prompt = `You are an expert trading coach. You are given PRE-COMPUTED month-over-month statistics, not raw trade logs. Write exactly ONE coaching paragraph (4-6 sentences) comparing this month to last month, grounded in the numbers below. Be specific and direct — call out what improved, what regressed, and one concrete focus for next month. No markdown, no headers, just the paragraph.

THIS MONTH (${monthString}): win rate ${thisStats.winRate}%, expectancy ${thisStats.expectancyR >= 0 ? "+" : ""}${thisStats.expectancyR}R, profit factor ${thisStats.profitFactor}, ${thisStats.n} trades, total P&L $${thisStats.totalPnl}
LAST MONTH (${prevMonthString}): win rate ${prevStats.winRate}%, expectancy ${prevStats.expectancyR >= 0 ? "+" : ""}${prevStats.expectancyR}R, profit factor ${prevStats.profitFactor}, ${prevStats.n} trades, total P&L $${prevStats.totalPnl}

${comparison}

Return ONLY the paragraph as plain text.`;

  try {
    const res = await fetch(CLAUDE_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json", "anthropic-version": "2023-06-01" },
      body: JSON.stringify({ model: CLAUDE_MODEL, max_tokens: 400, messages: [{ role: "user", content: prompt }] }),
    });
    if (!res.ok) throw new Error(`Claude API ${res.status}`);
    const data = await res.json();
    return (data.content || []).map(b => b.text || "").join("").trim() || null;
  } catch (e) {
    return null;
  }
}

// ---- main runner ----

export async function runMonthlyJournal(monthString, sendEmailFlag = true, force = false) {
  monthString = monthString || monthStr();
  const prevMonth = prevMonthStr(monthString);
  const { start, end } = monthRange(monthString);

  const store = await blobStore();
  const entries = await loadMonthEntries(store, monthString);
  const prevEntries = await loadMonthEntries(store, prevMonth);

  const liveEntries = entries.filter(e => e.accountType === "live");
  const prevLiveEntries = prevEntries.filter(e => e.accountType === "live");

  const stats = basicStats(entries);
  const liveStats = basicStats(liveEntries);
  const prevStats = basicStats(prevEntries);
  const prevLiveStats = basicStats(prevLiveEntries);

  const calibration = gradeCalibration(entries);
  const sessions = sessionBreakdown(entries);
  const symbols = symbolBreakdown(entries);
  const setups = setupBreakdown(entries);
  const streakData = streaks(entries);
  const drawdown = maxDrawdownDay(entries);
  const accuracy = gradeAccuracy(entries);
  const wowTrend = weekOverWeekTrend(entries);

  const bestSetup = setups[0] || null;
  const bestSession = sessions.length ? [...sessions].sort((a, b) => b.avgR - a.avgR)[0] : null;

  const accountKeys = [...new Set(entries.map(e => e.account).filter(Boolean))];
  const equityCurves = await loadMonthEquity(store, monthString, accountKeys);

  // Win-rate delta vs last month, for the comparison text + email.
  const winRateDelta = prevStats.n ? +(stats.winRate - prevStats.winRate).toFixed(1) : null;
  const trendImproving = wowTrend.length >= 2
    ? wowTrend[wowTrend.length - 1].winRate >= wowTrend[0].winRate
    : null;

  const comparisonLines = [
    `Win rate ${winRateDelta == null ? "— no prior month data" : `${winRateDelta >= 0 ? "+" : ""}${winRateDelta}pp vs last month`}`,
    bestSetup ? `Best setup type this month by total R: ${bestSetup.setup} (${bestSetup.totalR >= 0 ? "+" : ""}${bestSetup.totalR}R across ${bestSetup.trades} trades)` : "",
    bestSession ? `Most profitable session this month: ${bestSession.session} (${bestSession.avgR >= 0 ? "+" : ""}${bestSession.avgR}R avg, ${bestSession.winRate}% WR)` : "",
    wowTrend.length ? `Grade-accuracy trend across this month's weeks: ${wowTrend.map(w => `${w.week} ${w.winRate}%`).join(" -> ")}` : "",
    calibration.flags.length ? `Calibration flags: ${calibration.flags.join(" ")}` : "",
  ].filter(Boolean).join("\n");

  const analysisParagraph = entries.length
    ? await analyseWithClaude(monthString, prevMonth, stats, prevStats, comparisonLines)
    : null;

  const html = buildEmail(monthString, prevMonth, { start, end }, {
    entries, liveEntries, stats, liveStats, prevStats, prevLiveStats, winRateDelta,
    calibration, sessions, symbols, setups, streakData, drawdown, accuracy, wowTrend,
    trendImproving, bestSetup, bestSession, equityCurves, analysisParagraph,
  });
  const subject = `🗓️ KIH Monthly Rollup — ${monthString} · ${entries.length} trades · ${stats.winRate || 0}% WR`;
  const emailSent = sendEmailFlag ? await sendEmail(subject, html) : false;

  return {
    ok: true, month: monthString, prevMonth, range: { start, end },
    trades: entries.length, stats, liveStats, prevStats, winRateDelta,
    bestSetup, bestSession, wowTrend, trendImproving,
    emailSent, analysisParagraph,
  };
}

// ---- HTML email ----

const GRADE_COLORS = { "A+": "#10b981", "A": "#34d399", "B+": "#f59e0b", "B": "#fb7185", "C": "#7c8fa3" };

function buildEmail(monthString, prevMonth, range, d) {
  const {
    entries, liveEntries, stats, liveStats, prevStats, winRateDelta,
    calibration, sessions, symbols, setups, streakData, drawdown, accuracy, wowTrend,
    bestSetup, bestSession, equityCurves, analysisParagraph,
  } = d;

  const pfColor = stats.profitFactor >= 2 ? "#10b981" : stats.profitFactor >= 1.5 ? "#34d399" : stats.profitFactor >= 1 ? "#fbbf24" : "#f87171";
  const expColor = stats.expectancyR >= 0 ? "#34d399" : "#f87171";
  const wrDeltaColor = winRateDelta == null ? "#7c8fa3" : winRateDelta >= 0 ? "#34d399" : "#f87171";
  const liveColor = liveStats.totalPnl >= 0 ? "#34d399" : "#f87171";

  const summaryCards = [
    { label: "Monthly P&L (live)", value: `${liveStats.totalPnl >= 0 ? "+" : ""}$${liveStats.totalPnl}`, color: liveColor },
    { label: "Win Rate", value: `${stats.winRate}%`, color: "#f1f5f9" },
    { label: "vs Last Month", value: winRateDelta == null ? "—" : `${winRateDelta >= 0 ? "+" : ""}${winRateDelta}pp`, color: wrDeltaColor },
    { label: "Expectancy", value: `${stats.expectancyR >= 0 ? "+" : ""}${stats.expectancyR}R`, color: expColor },
    { label: "Profit Factor", value: `${stats.profitFactor === Infinity ? "∞" : stats.profitFactor}`, color: pfColor },
    { label: "Total Trades", value: `${entries.length}`, color: "#f1f5f9" },
  ];
  const summaryHtml = summaryCards.map(c => `
    <div style="flex:1;min-width:140px;background:#0f0f1a;border:1px solid #2a2a42;border-radius:10px;padding:13px;text-align:center">
      <div style="color:#7c8fa3;font-size:9px;letter-spacing:.6px;text-transform:uppercase">${c.label}</div>
      <div style="font-size:17px;font-weight:800;color:${c.color};margin-top:4px">${c.value}</div>
    </div>`).join("");

  const calRows = calibration.table.map(g => {
    const c = g.meetsBar ? "#34d399" : "#f87171";
    return `<tr>
      <td style="padding:5px 8px"><span style="background:${GRADE_COLORS[g.grade] || "#566070"};color:#09090f;padding:2px 10px;border-radius:20px;font-size:.75rem;font-weight:700">${g.grade}</span></td>
      <td style="padding:5px 8px;text-align:right;font-family:monospace">${g.trades}</td>
      <td style="padding:5px 8px;text-align:right;font-family:monospace;color:${c};font-weight:700">${g.winRate}%</td>
      <td style="padding:5px 8px;text-align:right;font-family:monospace">${g.avgR >= 0 ? "+" : ""}${g.avgR}R</td>
    </tr>`;
  }).join("");

  const setupRows = setups.map(s => `
    <tr>
      <td style="padding:5px 8px">${s.setup}</td>
      <td style="padding:5px 8px;text-align:right;font-family:monospace">${s.trades}</td>
      <td style="padding:5px 8px;text-align:right;font-family:monospace;color:${s.winRate >= 50 ? "#34d399" : "#f87171"}">${s.winRate}%</td>
      <td style="padding:5px 8px;text-align:right;font-family:monospace;color:${s.totalR >= 0 ? "#34d399" : "#f87171"};font-weight:700">${s.totalR >= 0 ? "+" : ""}${s.totalR}R</td>
    </tr>`).join("");

  const sessionRows = sessions.map(s => `
    <tr>
      <td style="padding:5px 8px">${s.session}</td>
      <td style="padding:5px 8px;text-align:right;font-family:monospace">${s.trades}</td>
      <td style="padding:5px 8px;text-align:right;font-family:monospace;color:${s.winRate >= 50 ? "#34d399" : "#f87171"}">${s.winRate}%</td>
      <td style="padding:5px 8px;text-align:right;font-family:monospace">${s.avgR >= 0 ? "+" : ""}${s.avgR}R</td>
    </tr>`).join("");

  const trendRows = wowTrend.map((w, i) => {
    const prev = wowTrend[i - 1];
    const arrow = prev ? (w.winRate >= prev.winRate ? "▲" : "▼") : "";
    const arrowColor = prev ? (w.winRate >= prev.winRate ? "#34d399" : "#f87171") : "#7c8fa3";
    return `<tr>
      <td style="padding:4px 8px">${w.week}</td>
      <td style="padding:4px 8px;text-align:right">${w.trades}</td>
      <td style="padding:4px 8px;text-align:right;font-weight:700">${w.winRate}%</td>
      <td style="padding:4px 8px;text-align:right;color:${arrowColor}">${arrow}</td>
    </tr>`;
  }).join("");

  const equityHtml = Object.entries(equityCurves).map(([account, hist]) => {
    const values = hist.map(h => h.balance);
    const spark = sparkline(values);
    const change = values.length > 1 ? +(values[values.length - 1] - values[0]).toFixed(2) : 0;
    const changeColor = change >= 0 ? "#34d399" : "#f87171";
    return `
    <div style="font-family:monospace;font-size:.82rem;margin-bottom:6px">
      <span style="color:#f1f5f9;font-weight:700">${account}</span><br>
      <span style="font-size:1.1rem;letter-spacing:1px">${spark}</span>
      <span style="color:${changeColor};margin-left:8px">${change >= 0 ? "+" : ""}$${change} this month</span>
    </div>`;
  }).join("");

  const fillRows = entries.slice(0, 40).map(e => {
    const pnlColor = e.pnl == null ? "#7c8fa3" : e.pnl >= 0 ? "#34d399" : "#f87171";
    return `<tr>
      <td style="padding:4px 8px;color:#7c8fa3;font-size:.74rem">${e.date}</td>
      <td style="padding:4px 8px;font-size:.8rem">${e.symbol}</td>
      <td style="padding:4px 8px;text-align:center">
        <span style="background:${GRADE_COLORS[e.grade] || "#566070"};color:#09090f;padding:1px 7px;border-radius:9px;font-size:.7rem;font-weight:700">${e.grade || "—"}</span>
      </td>
      <td style="padding:4px 8px;text-align:right;color:${pnlColor};font-weight:700">${e.pnl == null ? "—" : `${e.pnl >= 0 ? "+" : ""}$${e.pnl}`}</td>
      <td style="padding:4px 8px;text-align:right;color:${pnlColor};font-size:.74rem">${e.r == null ? "—" : `${e.r >= 0 ? "+" : ""}${e.r}R`}</td>
    </tr>`;
  }).join("");

  return `
<div style="max-width:680px;margin:0 auto;font-family:Arial,sans-serif;background:#09090f;color:#f1f5f9;padding:24px;border-radius:16px">

  <div style="text-align:center;border-bottom:1px solid #2a2a42;padding-bottom:18px;margin-bottom:20px">
    <div style="color:#fbbf24;font-weight:700;letter-spacing:3px;font-size:11px">KINGDOM IMPACT HOLDINGS</div>
    <div style="font-size:22px;font-weight:800;margin:6px 0 4px">Monthly Rollup</div>
    <div style="color:#7c8fa3;font-size:.82rem">${monthString} · ${range.start} → ${range.end} · vs ${prevMonth}</div>
  </div>

  <div style="display:flex;gap:8px;margin-bottom:20px;flex-wrap:wrap">${summaryHtml}</div>

  ${analysisParagraph ? `
  <div style="background:rgba(245,158,11,.07);border:1px solid rgba(245,158,11,.25);border-radius:10px;padding:16px;margin-bottom:20px">
    <div style="color:#fbbf24;font-size:10px;font-weight:700;letter-spacing:1px;text-transform:uppercase;margin-bottom:8px">CLAUDE'S MONTHLY NOTE</div>
    <p style="color:#f1f5f9;font-size:.88rem;line-height:1.7;margin:0">${analysisParagraph}</p>
  </div>` : entries.length ? "" : `<div style="text-align:center;padding:20px;color:#7c8fa3">No trades recorded this month.</div>`}

  ${bestSetup || bestSession ? `
  <div style="display:flex;gap:12px;margin-bottom:20px;flex-wrap:wrap">
    ${bestSetup ? `<div style="flex:1;min-width:220px;background:#0a1f14;border:1px solid #1a3a28;border-radius:10px;padding:14px">
      <div style="color:#34d399;font-size:10px;font-weight:700;letter-spacing:1px;text-transform:uppercase;margin-bottom:4px">🏆 Best Setup This Month</div>
      <div style="color:#f1f5f9;font-size:.9rem;font-weight:700">${bestSetup.setup}</div>
      <div style="color:#7c8fa3;font-size:.78rem;margin-top:2px">${bestSetup.totalR >= 0 ? "+" : ""}${bestSetup.totalR}R across ${bestSetup.trades} trades · ${bestSetup.winRate}% WR</div>
    </div>` : ""}
    ${bestSession ? `<div style="flex:1;min-width:220px;background:#0a1420;border:1px solid #1a2a3a;border-radius:10px;padding:14px">
      <div style="color:#06b6d4;font-size:10px;font-weight:700;letter-spacing:1px;text-transform:uppercase;margin-bottom:4px">🕐 Most Profitable Session</div>
      <div style="color:#f1f5f9;font-size:.9rem;font-weight:700">${bestSession.session}</div>
      <div style="color:#7c8fa3;font-size:.78rem;margin-top:2px">${bestSession.avgR >= 0 ? "+" : ""}${bestSession.avgR}R avg · ${bestSession.winRate}% WR</div>
    </div>` : ""}
  </div>` : ""}

  ${trendRows ? `
  <div style="margin-bottom:20px">
    <div style="color:#fbbf24;font-size:11px;font-weight:700;letter-spacing:1px;text-transform:uppercase;margin-bottom:10px">📈 Grade-Accuracy Trend This Month</div>
    <table style="width:100%;border-collapse:collapse;font-size:.85rem;font-family:monospace">
      <tr style="color:#7c8fa3;font-size:.7rem"><td style="padding:4px 8px">WEEK</td><td style="padding:4px 8px;text-align:right">TRADES</td><td style="padding:4px 8px;text-align:right">WIN RATE</td><td style="padding:4px 8px;text-align:right"></td></tr>
      ${trendRows}
    </table>
  </div>` : ""}

  ${calRows ? `
  <div style="margin-bottom:20px">
    <div style="color:#fbbf24;font-size:11px;font-weight:700;letter-spacing:1px;text-transform:uppercase;margin-bottom:10px">🎯 Grade Calibration This Month</div>
    <table style="width:100%;border-collapse:collapse;font-size:.85rem">
      <tr style="color:#7c8fa3;font-size:.72rem"><td style="padding:4px 8px">GRADE</td><td style="padding:4px 8px;text-align:right">TRADES</td><td style="padding:4px 8px;text-align:right">WIN RATE</td><td style="padding:4px 8px;text-align:right">AVG R</td></tr>
      ${calRows}
    </table>
  </div>` : ""}

  ${setupRows ? `
  <div style="margin-bottom:20px">
    <div style="color:#fbbf24;font-size:11px;font-weight:700;letter-spacing:1px;text-transform:uppercase;margin-bottom:10px">⚙️ Setup Type Breakdown</div>
    <table style="width:100%;border-collapse:collapse;font-size:.85rem">
      <tr style="color:#7c8fa3;font-size:.72rem"><td style="padding:4px 8px">SETUP</td><td style="padding:4px 8px;text-align:right">TRADES</td><td style="padding:4px 8px;text-align:right">WIN RATE</td><td style="padding:4px 8px;text-align:right">TOTAL R</td></tr>
      ${setupRows}
    </table>
  </div>` : ""}

  ${sessionRows ? `
  <div style="margin-bottom:20px">
    <div style="color:#fbbf24;font-size:11px;font-weight:700;letter-spacing:1px;text-transform:uppercase;margin-bottom:10px">🕐 Session Performance This Month</div>
    <table style="width:100%;border-collapse:collapse;font-size:.85rem">
      <tr style="color:#7c8fa3;font-size:.72rem"><td style="padding:4px 8px">SESSION</td><td style="padding:4px 8px;text-align:right">TRADES</td><td style="padding:4px 8px;text-align:right">WIN RATE</td><td style="padding:4px 8px;text-align:right">AVG R</td></tr>
      ${sessionRows}
    </table>
  </div>` : ""}

  ${equityHtml ? `
  <div style="margin-bottom:20px;background:#0f0f1a;border:1px solid #2a2a42;border-radius:10px;padding:14px">
    <div style="color:#fbbf24;font-size:11px;font-weight:700;letter-spacing:1px;text-transform:uppercase;margin-bottom:10px">📊 Equity Curve This Month</div>
    ${equityHtml}
  </div>` : ""}

  ${entries.length ? `
  <div style="margin-bottom:20px">
    <div style="color:#fbbf24;font-size:11px;font-weight:700;letter-spacing:1px;text-transform:uppercase;margin-bottom:10px">📋 All Round-Trips This Month${entries.length > 40 ? " (first 40)" : ""}</div>
    <table style="width:100%;border-collapse:collapse;font-family:monospace">
      <tr style="color:#566070;font-size:.7rem;border-bottom:1px solid #2a2a42">
        <td style="padding:4px 8px">DATE</td><td style="padding:4px 8px">SYMBOL</td><td style="padding:4px 8px;text-align:center">GRD</td><td style="padding:4px 8px;text-align:right">P&L</td><td style="padding:4px 8px;text-align:right">R</td>
      </tr>
      ${fillRows}
    </table>
  </div>` : ""}

  <div style="border-top:1px solid #2a2a42;padding-top:14px;text-align:center;color:#566070;font-size:.72rem;line-height:1.6">
    Generated by KIH Auto-Journal · Powered by Claude AI<br>
    <span style="color:#fbbf24">Faith. Excellence. Impact.</span>
  </div>
</div>`;
}

export default async (req) => {
  try {
    const url = new URL(req.url);
    let month = url.searchParams.get("month") || null;
    let email = true;
    let force = req.method === "GET"; // manual GET trigger always runs regardless of date
    if (req.method === "POST") {
      try {
        const b = await req.json();
        month = b.month || month;
        if (typeof b.email === "boolean") email = b.email;
        force = true; // UI-triggered runs always execute regardless of date
      } catch {}
    }
    // On the SCHEDULED trigger (no query/body), only actually run on the
    // first Friday of the month — see isFirstFridayOfMonth's note on cron
    // day-field semantics for why this guard lives in code, not the schedule.
    if (!force && !isFirstFridayOfMonth(new Date())) {
      return new Response(JSON.stringify({ ok: true, skipped: true, reason: "not the first Friday of the month" }), {
        status: 200, headers: { "Content-Type": "application/json" },
      });
    }
    const result = await runMonthlyJournal(month, email, force);
    return new Response(JSON.stringify(result), {
      status: 200, headers: { "Content-Type": "application/json" },
    });
  } catch (e) {
    return new Response(JSON.stringify({ ok: false, error: e.message }), {
      status: 500, headers: { "Content-Type": "application/json" },
    });
  }
};

export const config = {
  // Every Friday 22:30 UTC; isFirstFridayOfMonth() inside the handler skips
  // every Friday except the first one each month.
  schedule: "30 22 * * 5",
};
