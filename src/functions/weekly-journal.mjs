// ============================================================
// KIH Weekly Journal — professional rebuild.
//
// Runs every Friday at 22:00 UTC (= 5PM CST / end of NY session).
//
// What it does:
//  1. Pulls the week's ROUND-TRIP rows from the journal blob (written by
//     auto-journal.mjs, paired by positionId in lib/_tradelocker.mjs).
//  2. Computes everything with lib/_stats.mjs: expectancy, profit factor,
//     grade calibration (is your grading honest?), session performance,
//     symbol edge report, consecutive win/loss streaks, max drawdown day.
//  3. Builds a real daily equity-curve sparkline per account from the
//     balance-history snapshots auto-journal.mjs records each day.
//  4. Sends Claude a PRE-COMPUTED STATS SUMMARY (not raw rows) and asks for
//     3 specific behavioral insights + 2 rule changes to test next week.
//  5. Emails a rich HTML weekly report via Resend.
//  6. Returns JSON so the UI "Analyse Week" / "Analyse + Email Me" buttons
//     also work.
//
// Endpoints:
//   GET  /.netlify/functions/weekly-journal                    (trigger manually)
//   GET  /.netlify/functions/weekly-journal?week=2026-W25       (specific ISO week)
//   POST { week, email }                                        (from UI button)
//
// Schedule: "0 22 * * 5"  (Fridays 22:00 UTC)
// ============================================================

import { sendEmail } from "./lib/_notify.mjs";
import { getStore } from "../shims/blobs-kv-shim.mjs";
import {
  basicStats, gradeCalibration, sessionBreakdown, symbolBreakdown,
  streaks, maxDrawdownDay, sparkline,
} from "./lib/_stats.mjs";

const STORE_NAME = "kih-trades";
const CLAUDE_MODEL = "claude-sonnet-4-6";
const CLAUDE_URL = "https://api.anthropic.com/v1/messages";

// ---- helpers ----

async function blobStore() {
  return getStore(STORE_NAME);
}

function isoWeek(date = new Date()) {
  const d = new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()));
  const day = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - day);
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  const weekNum = Math.ceil((((d - yearStart) / 86400000) + 1) / 7);
  return `${d.getUTCFullYear()}-W${String(weekNum).padStart(2, "0")}`;
}

function weekDateRange(isoWeekStr) {
  // "2026-W25" → { start: "2026-06-15", end: "2026-06-21" }
  const [year, wk] = isoWeekStr.split("-W").map(Number);
  const jan4 = new Date(Date.UTC(year, 0, 4));
  const startOfWeek1 = new Date(jan4);
  startOfWeek1.setUTCDate(jan4.getUTCDate() - ((jan4.getUTCDay() || 7) - 1));
  const start = new Date(startOfWeek1);
  start.setUTCDate(start.getUTCDate() + (wk - 1) * 7);
  const end = new Date(start);
  end.setUTCDate(end.getUTCDate() + 6);
  return {
    start: start.toISOString().slice(0, 10),
    end: end.toISOString().slice(0, 10),
  };
}

// ---- load journal entries (round-trip rows) for a week ----

async function loadWeekEntries(store, weekStr) {
  let journal = [];
  try { journal = (await store.get("journal", { type: "json" })) || []; } catch {}
  const { start, end } = weekDateRange(weekStr);
  // Sort chronologically — streak detection requires this order.
  return journal
    .filter(r => r.date >= start && r.date <= end)
    .sort((a, b) => (a.entryAt || a.date || "").localeCompare(b.entryAt || b.date || ""));
}

// ---- load backtest stats for a symbol (written by runBacktest in lib/_backtest.mjs) ----
// Real key format is `backtest-stats:<SYMBOL with / replaced by ->` — the
// previous version of this file read a key that backtest never wrote
// (`backtest:<sym>:stats` with underscores), so this section silently always
// came back empty. Fixed to match the actual writer.
async function loadBacktestStats(store, symbol) {
  const key = `backtest-stats:${symbol.replace(/\//g, "-")}`;
  try {
    const rec = await store.get(key, { type: "json" });
    return rec?.stats || null;
  } catch { return null; }
}

// ---- equity curve: daily balances per account this week, from the
// balance-history snapshots auto-journal.mjs writes ----
async function loadEquityCurves(store, weekStr, accountKeys) {
  const { start, end } = weekDateRange(weekStr);
  const curves = {};
  for (const key of accountKeys) {
    try {
      const hist = (await store.get(`balance-history:${key}`, { type: "json" })) || [];
      const inWeek = hist.filter(h => h.date >= start && h.date <= end).sort((a, b) => a.date.localeCompare(b.date));
      if (inWeek.length) curves[key] = inWeek;
    } catch {}
  }
  return curves;
}

// ---- ask Claude to analyse the week, fed PRE-COMPUTED STATS not raw rows ----

async function analyseWithClaude(weekStr, summary) {
  const prompt = `You are an expert institutional order-flow trading coach analysing a trader's week. You are given PRE-COMPUTED statistics, not raw trade logs — do not invent numbers beyond what's given.

WEEK: ${weekStr}

${summary}

Return a JSON object with EXACTLY these keys (no markdown, raw JSON only):

{
  "weekSummary": "2-3 sentence plain English overview of the week, referencing actual numbers above",
  "calibrationNote": "1-2 sentences on whether the grading is honest, referencing the calibration table/flags above (or 'Grading looks well-calibrated this week' if no flags)",
  "sessionNote": "1-2 sentences naming the best and worst session by the data above",
  "behavioralInsights": [
    "Specific insight 1 grounded in the streak/session/grade data above",
    "Specific insight 2",
    "Specific insight 3"
  ],
  "ruleChangesToTest": [
    "One concrete rule change to test next week, e.g. a session to avoid or a grade threshold to raise",
    "A second concrete rule change"
  ],
  "edgeScore": 72
}

edgeScore is 0-100, your holistic read of how strong this week's edge was (expectancy, profit factor, and calibration all matter). Be specific and brief — reference the actual sessions/grades/symbols named above, not generic advice.`;

  try {
    const res = await fetch(CLAUDE_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json", "anthropic-version": "2023-06-01" },
      body: JSON.stringify({
        model: CLAUDE_MODEL,
        max_tokens: 1000,
        messages: [{ role: "user", content: prompt }],
      }),
    });
    if (!res.ok) throw new Error(`Claude API ${res.status}`);
    const data = await res.json();
    const text = (data.content || []).map(b => b.text || "").join("");
    const clean = text.replace(/```json|```/g, "").trim();
    return JSON.parse(clean);
  } catch (e) {
    return { error: e.message };
  }
}

// Build the compact, pre-computed text block sent to Claude — this is the
// "structured summary instead of 472 raw fills" the spec calls for.
function buildStatsSummaryText(stats, calibration, sessions, symbols, streakData, drawdown, gradeFlags) {
  const lines = [];
  lines.push(`Win rate: ${stats.winRate}%, Expectancy: ${stats.expectancyR >= 0 ? "+" : ""}${stats.expectancyR}R, Profit Factor: ${stats.profitFactor}`);
  lines.push(`Total trades: ${stats.n} (${stats.wins}W / ${stats.losses}L), Total P&L (matched round-trips): $${stats.totalPnl}`);
  if (stats.unmatchedCount) lines.push(`Unmatched/flagged trades (excluded from stats above): ${stats.unmatchedCount}`);

  if (calibration.table.length) {
    lines.push(`Grade calibration: ${calibration.table.map(g => `${g.grade} ${g.winRate}%`).join(", ")}`);
  }
  if (calibration.flags.length) {
    lines.push(`Calibration flags: ${calibration.flags.join(" ")}`);
  }

  if (sessions.length) {
    const best = sessions[0];
    const worst = [...sessions].sort((a, b) => a.winRate - b.winRate)[0];
    lines.push(`Best session: ${best.session} (${best.winRate}% WR, ${best.trades} trades)`);
    if (worst.session !== best.session) lines.push(`Worst session: ${worst.session} (${worst.winRate}% WR, ${worst.trades} trades)`);
  }

  const overTraded = symbols.filter(s => s.overTraded);
  if (overTraded.length) {
    lines.push(`Over-traded symbol(s): ${overTraded.map(s => `${s.symbol} (${s.trades} trades)`).join(", ")}`);
  }

  if (streakData.worstLossRun.length >= 2) {
    lines.push(`Worst losing streak this week: ${streakData.worstLossRun.length} in a row — mostly grade ${streakData.worstLossRun.grade}, session ${streakData.worstLossRun.session}, symbol ${streakData.worstLossRun.symbol}`);
  }
  if (streakData.current.type && streakData.current.length >= 2) {
    lines.push(`Current streak going into next week: ${streakData.current.length} ${streakData.current.type}s in a row`);
  }

  if (drawdown) {
    lines.push(`Max drawdown day: ${drawdown.date} ($${drawdown.pnl})`);
  }

  return lines.join("\n");
}

// ---- main runner ----

export async function runWeeklyJournal(weekStr, sendEmailFlag = true) {
  weekStr = weekStr || isoWeek();
  const weekDateR = weekDateRange(weekStr);

  const store = await blobStore();
  const entries = await loadWeekEntries(store, weekStr);

  const liveEntries = entries.filter(e => e.accountType === "live");
  const demoEntries = entries.filter(e => e.accountType !== "live");

  // ---- core stats (live + demo combined for behavioral analysis; P&L split for the headline) ----
  const stats = basicStats(entries);
  const liveStats = basicStats(liveEntries);
  const calibration = gradeCalibration(entries);
  const sessions = sessionBreakdown(entries);
  const symbols = symbolBreakdown(entries);
  const streakData = streaks(entries);
  const drawdown = maxDrawdownDay(entries);

  // ---- backtest comparison per symbol traded this week ----
  const symbolNames = [...new Set(entries.map(e => e.symbol).filter(Boolean))];
  const backtestBySymbol = {};
  for (const sym of symbolNames) {
    const bt = await loadBacktestStats(store, sym);
    if (bt) backtestBySymbol[sym] = bt;
  }

  // ---- equity curves per account ----
  const accountKeys = [...new Set(entries.map(e => e.account).filter(Boolean))];
  const equityCurves = await loadEquityCurves(store, weekStr, accountKeys);

  // ---- Claude analysis fed pre-computed stats, not raw rows ----
  const summaryText = buildStatsSummaryText(stats, calibration, sessions, symbols, streakData, drawdown, calibration.flags);
  const analysis = entries.length
    ? await analyseWithClaude(weekStr, summaryText)
    : { weekSummary: "No trades recorded this week.", behavioralInsights: [], ruleChangesToTest: [], edgeScore: 0 };

  // ---- build + send email ----
  const html = buildEmail(weekStr, weekDateR, {
    entries, liveEntries, demoEntries, stats, liveStats, calibration, sessions,
    symbols, streakData, drawdown, backtestBySymbol, equityCurves, analysis,
  });
  const subject = `📊 KIH Weekly Journal — ${weekStr} · ${entries.length} trades · Edge ${analysis?.edgeScore ?? "—"}%`;
  const emailSent = sendEmailFlag ? await sendEmail(subject, html) : false;

  return {
    ok: true,
    week: weekStr,
    weekRange: weekDateR,
    fills: entries.length,
    symbols: symbolNames,
    stats, calibration, sessions, symbolBreakdown: symbols, streaks: streakData, drawdown,
    edgeScore: analysis?.edgeScore,
    emailSent,
    analysis,
  };
}

// ---- HTML email ----

const GRADE_COLORS = { "A+": "#10b981", "A": "#34d399", "B+": "#f59e0b", "B": "#fb7185", "C": "#7c8fa3" };

function buildEmail(weekStr, weekDateR, d) {
  const { entries, liveEntries, demoEntries, stats, calibration, sessions, symbols, streakData, drawdown, backtestBySymbol, equityCurves, analysis } = d;

  const edgeScore = analysis?.edgeScore ?? "—";
  const edgeColor = edgeScore >= 70 ? "#10b981" : edgeScore >= 50 ? "#f59e0b" : "#f87171";
  const pfColor = stats.profitFactor >= 2 ? "#10b981" : stats.profitFactor >= 1.5 ? "#34d399" : stats.profitFactor >= 1 ? "#fbbf24" : "#f87171";
  const expColor = stats.expectancyR >= 0 ? "#34d399" : "#f87171";

  // ---- Executive summary bar (8 numbers) ----
  const bestGradeEntry = calibration.table.slice().sort((a, b) => b.winRate - a.winRate)[0];
  const bestGradeStr = bestGradeEntry ? `${bestGradeEntry.grade} went ${bestGradeEntry.trades - Math.round(bestGradeEntry.trades * (1 - bestGradeEntry.winRate / 100))}/${bestGradeEntry.trades}` : "—";
  const streakStr = streakData.current.type ? `${streakData.current.length} ${streakData.current.type}${streakData.current.length !== 1 ? "s" : ""}` : "—";

  const execCards = [
    { label: "Total P&L (live)", value: `${d.liveStats.totalPnl >= 0 ? "+" : ""}$${d.liveStats.totalPnl}`, color: d.liveStats.totalPnl >= 0 ? "#34d399" : "#f87171" },
    { label: "Win Rate", value: `${stats.winRate}%`, color: "#f1f5f9" },
    { label: "Expectancy", value: `${stats.expectancyR >= 0 ? "+" : ""}${stats.expectancyR}R`, color: expColor },
    { label: "Profit Factor", value: `${stats.profitFactor === Infinity ? "∞" : stats.profitFactor}`, color: pfColor },
    { label: "Avg Win/Loss", value: `$${stats.avgWinD} / $${stats.avgLossD}`, color: "#f1f5f9" },
    { label: "Max Drawdown Day", value: drawdown ? `${drawdown.date.slice(5)} ($${drawdown.pnl})` : "—", color: drawdown ? "#f87171" : "#7c8fa3" },
    { label: "Best Grade WR", value: bestGradeStr, color: "#fbbf24" },
    { label: "Current Streak", value: streakStr, color: streakData.current.type === "win" ? "#34d399" : streakData.current.type === "loss" ? "#f87171" : "#7c8fa3" },
  ];
  const execHtml = execCards.map(c => `
    <div style="flex:1;min-width:130px;background:#0f0f1a;border:1px solid #2a2a42;border-radius:10px;padding:12px;text-align:center">
      <div style="color:#7c8fa3;font-size:9px;letter-spacing:.6px;text-transform:uppercase">${c.label}</div>
      <div style="font-size:15px;font-weight:800;color:${c.color};margin-top:4px">${c.value}</div>
    </div>`).join("");

  // ---- Grade calibration table ----
  const calRows = calibration.table.map(g => {
    const c = g.meetsBar ? "#34d399" : "#f87171";
    return `<tr>
      <td style="padding:5px 8px"><span style="background:${GRADE_COLORS[g.grade] || "#566070"};color:#09090f;padding:2px 10px;border-radius:20px;font-size:.75rem;font-weight:700">${g.grade}</span></td>
      <td style="padding:5px 8px;text-align:right;font-family:monospace">${g.trades}</td>
      <td style="padding:5px 8px;text-align:right;font-family:monospace;color:${c};font-weight:700">${g.winRate}%</td>
      <td style="padding:5px 8px;text-align:right;font-family:monospace">${g.avgR >= 0 ? "+" : ""}${g.avgR}R</td>
      <td style="padding:5px 8px;text-align:right;color:#7c8fa3;font-size:.78rem">&gt; ${g.shouldBeWR}% WR</td>
    </tr>`;
  }).join("");
  const calFlagsHtml = calibration.flags.map(f =>
    `<div style="padding:6px 10px;background:rgba(248,113,113,.08);border-left:3px solid #f87171;border-radius:0 6px 6px 0;font-size:.8rem;color:#fca5a5;margin-bottom:4px">⚠️ ${f}</div>`
  ).join("");

  // ---- Session performance table ----
  const sessionRows = sessions.map(s => `
    <tr>
      <td style="padding:5px 8px">${s.session}</td>
      <td style="padding:5px 8px;text-align:right;font-family:monospace">${s.trades}</td>
      <td style="padding:5px 8px;text-align:right;font-family:monospace;color:${s.winRate >= 50 ? "#34d399" : "#f87171"}">${s.winRate}%</td>
      <td style="padding:5px 8px;text-align:right;font-family:monospace">${s.avgR >= 0 ? "+" : ""}${s.avgR}R</td>
      <td style="padding:5px 8px;color:#7c8fa3">${s.bestSymbol}</td>
    </tr>`).join("");

  // ---- Symbol edge report ----
  const symbolCards = symbols.map(s => {
    const bt = backtestBySymbol[s.symbol];
    const gradeDist = Object.entries(s.gradeDistribution).map(([g, n]) => `${g}×${n}`).join(" · ");
    return `
    <div style="background:#0f0f1a;border:1px solid #2a2a42;border-radius:10px;padding:14px;margin-bottom:10px">
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;flex-wrap:wrap;gap:6px">
        <span style="font-weight:700;font-size:1rem;color:#f1f5f9">${s.symbol}${s.overTraded ? ' <span style="color:#fbbf24;font-size:.7rem">⚠ over-traded</span>' : ""}</span>
        <span style="background:#1a1a28;border:1px solid #2a2a42;color:#fbbf24;font-family:monospace;font-size:.78rem;padding:2px 10px;border-radius:20px">${s.trades} trade${s.trades !== 1 ? "s" : ""} · ${s.winRate}% WR</span>
      </div>
      <table style="width:100%;font-size:.82rem;border-collapse:collapse">
        <tr><td style="color:#7c8fa3;padding:3px 0;width:140px">Avg R / Avg hold</td><td style="color:#f1f5f9">${s.avgR >= 0 ? "+" : ""}${s.avgR}R · ${s.avgHoldMin}m</td></tr>
        <tr><td style="color:#7c8fa3;padding:3px 0">Best session</td><td style="color:#34d399">${s.bestSession}</td></tr>
        <tr><td style="color:#7c8fa3;padding:3px 0">Grade distribution</td><td style="color:#b0bdcc;font-family:monospace">${gradeDist}</td></tr>
        ${bt ? `<tr><td style="color:#7c8fa3;padding:3px 0">Backtest edge</td><td style="color:#b0bdcc">${bt.winRate != null ? bt.winRate + "% WR historically" : "see backtest"}</td></tr>` : ""}
      </table>
    </div>`;
  }).join("");

  // ---- Consecutive loss/win analysis ----
  const streakHtml = `
    <table style="width:100%;font-size:.85rem;border-collapse:collapse">
      <tr><td style="color:#7c8fa3;padding:4px 0;width:200px">Current streak</td><td style="color:#f1f5f9;font-weight:700">${streakStr || "—"}</td></tr>
      <tr><td style="color:#7c8fa3;padding:4px 0">Longest losing streak</td><td style="color:#f87171">${streakData.longestLossStreak}</td></tr>
      <tr><td style="color:#7c8fa3;padding:4px 0">Longest winning streak</td><td style="color:#34d399">${streakData.longestWinStreak}</td></tr>
      ${streakData.worstLossRun.length >= 2 ? `<tr><td style="color:#7c8fa3;padding:4px 0;vertical-align:top">Worst run pattern</td><td style="color:#fbbf24">${streakData.worstLossRun.length} losses in a row — mostly grade ${streakData.worstLossRun.grade}, ${streakData.worstLossRun.session} session, ${streakData.worstLossRun.symbol}</td></tr>` : ""}
    </table>`;

  // ---- Equity curve sparklines ----
  const equityHtml = Object.entries(equityCurves).map(([account, hist]) => {
    const values = hist.map(h => h.balance);
    const spark = sparkline(values);
    const change = values.length > 1 ? +(values[values.length - 1] - values[0]).toFixed(2) : 0;
    const changeColor = change >= 0 ? "#34d399" : "#f87171";
    return `
    <div style="font-family:monospace;font-size:.82rem;margin-bottom:6px">
      <span style="color:#f1f5f9;font-weight:700">${account}</span>
      <span style="color:#7c8fa3">  ${values.map(v => "$" + v.toLocaleString()).join(" → ")}</span><br>
      <span style="font-size:1.1rem;letter-spacing:1px">${spark}</span>
      <span style="color:${changeColor};margin-left:8px">${change >= 0 ? "+" : ""}$${change} this week</span>
    </div>`;
  }).join("");

  // ---- Claude analysis blocks ----
  const insightRows = (analysis?.behavioralInsights || []).map((i, n) =>
    `<div style="padding:10px 14px;background:#0f0f1a;border-left:3px solid #f59e0b;border-radius:0 8px 8px 0;margin-bottom:8px;font-size:.85rem;color:#f1f5f9">
      <span style="color:#7c8fa3;font-size:.72rem;text-transform:uppercase;letter-spacing:.05em">Insight ${n + 1}</span><br>${i}
    </div>`
  ).join("");
  const ruleRows = (analysis?.ruleChangesToTest || []).map(f =>
    `<div style="display:flex;gap:10px;padding:8px 0;border-bottom:1px solid #1a1a28;font-size:.85rem">
      <span style="color:#fbbf24;font-size:1rem;flex-shrink:0">→</span>
      <span style="color:#f1f5f9">${f}</span>
    </div>`
  ).join("");

  const fillRows = entries.slice(0, 30).map(e => {
    const pnlColor = e.pnl == null ? "#7c8fa3" : e.pnl >= 0 ? "#34d399" : "#f87171";
    return `<tr>
      <td style="padding:5px 8px;color:#7c8fa3;font-size:.75rem">${e.date}</td>
      <td style="padding:5px 8px;font-size:.82rem;color:#f1f5f9">${e.symbol}</td>
      <td style="padding:5px 8px;font-size:.82rem;color:${e.direction === "Long" ? "#06b6d4" : "#c084fc"}">${e.direction}</td>
      <td style="padding:5px 8px;text-align:center">
        <span style="background:${GRADE_COLORS[e.grade] || "#566070"};color:#09090f;padding:1px 8px;border-radius:10px;font-size:.72rem;font-weight:700">${e.grade || "—"}</span>
      </td>
      <td style="padding:5px 8px;font-size:.78rem;color:#7c8fa3">${e.session || "—"}</td>
      <td style="padding:5px 8px;text-align:right;color:${pnlColor};font-weight:700">${e.pnl == null ? "—" : `${e.pnl >= 0 ? "+" : ""}$${e.pnl}`}</td>
      <td style="padding:5px 8px;text-align:right;color:${pnlColor};font-size:.78rem">${e.r == null ? "—" : `${e.r >= 0 ? "+" : ""}${e.r}R`}</td>
      <td style="padding:5px 8px;font-size:.72rem;color:#566070">${e.account || "—"}</td>
    </tr>`;
  }).join("");

  return `
<div style="max-width:680px;margin:0 auto;font-family:Arial,sans-serif;background:#09090f;color:#f1f5f9;padding:24px;border-radius:16px">

  <!-- Header -->
  <div style="text-align:center;border-bottom:1px solid #2a2a42;padding-bottom:18px;margin-bottom:20px">
    <div style="color:#fbbf24;font-weight:700;letter-spacing:3px;font-size:11px">KINGDOM IMPACT HOLDINGS</div>
    <div style="font-size:22px;font-weight:800;margin:6px 0 4px">Weekly Journal Report</div>
    <div style="color:#7c8fa3;font-size:.82rem">${weekStr} · ${weekDateR.start} → ${weekDateR.end}</div>
  </div>

  <!-- Executive summary bar (8 numbers) -->
  <div style="display:flex;gap:8px;margin-bottom:20px;flex-wrap:wrap">${execHtml}</div>

  <!-- Edge score + symbols -->
  <div style="display:flex;gap:12px;margin-bottom:20px;flex-wrap:wrap">
    <div style="flex:1;min-width:140px;background:#0f0f1a;border:1px solid #2a2a42;border-radius:10px;padding:14px;text-align:center">
      <div style="color:#7c8fa3;font-size:10px;letter-spacing:1px;text-transform:uppercase">Edge Score</div>
      <div style="font-size:28px;font-weight:800;color:${edgeColor};margin:4px 0">${edgeScore}${typeof edgeScore === "number" ? "%" : ""}</div>
      <div style="color:#566070;font-size:.72rem">Claude AI analysis</div>
    </div>
    <div style="flex:1;min-width:140px;background:#0f0f1a;border:1px solid #2a2a42;border-radius:10px;padding:14px;text-align:center">
      <div style="color:#7c8fa3;font-size:10px;letter-spacing:1px;text-transform:uppercase">Total Trades</div>
      <div style="font-size:28px;font-weight:800;color:#f1f5f9;margin:4px 0">${entries.length}</div>
      <div style="color:#566070;font-size:.72rem">${liveEntries.length} live · ${demoEntries.length} demo</div>
    </div>
    <div style="flex:1;min-width:140px;background:#0f0f1a;border:1px solid #2a2a42;border-radius:10px;padding:14px;text-align:center">
      <div style="color:#7c8fa3;font-size:10px;letter-spacing:1px;text-transform:uppercase">Symbols Traded</div>
      <div style="font-size:28px;font-weight:800;color:#f1f5f9;margin:4px 0">${symbols.length}</div>
      <div style="color:#566070;font-size:.72rem">unique assets</div>
    </div>
  </div>

  <!-- Summary -->
  ${analysis?.weekSummary ? `
  <div style="background:rgba(245,158,11,.07);border:1px solid rgba(245,158,11,.25);border-radius:10px;padding:14px;margin-bottom:16px">
    <div style="color:#fbbf24;font-size:10px;font-weight:700;letter-spacing:1px;text-transform:uppercase;margin-bottom:6px">WEEK SUMMARY</div>
    <p style="color:#f1f5f9;font-size:.87rem;line-height:1.6;margin:0">${analysis.weekSummary}</p>
  </div>` : ""}

  <!-- Grade calibration -->
  ${calRows ? `
  <div style="margin-bottom:20px">
    <div style="color:#fbbf24;font-size:11px;font-weight:700;letter-spacing:1px;text-transform:uppercase;margin-bottom:10px">🎯 Grade Calibration — is your grading honest?</div>
    <table style="width:100%;border-collapse:collapse;font-size:.85rem;margin-bottom:8px">
      <tr style="color:#7c8fa3;font-size:.72rem"><td style="padding:4px 8px">GRADE</td><td style="padding:4px 8px;text-align:right">TRADES</td><td style="padding:4px 8px;text-align:right">WIN RATE</td><td style="padding:4px 8px;text-align:right">AVG R</td><td style="padding:4px 8px;text-align:right">SHOULD BE</td></tr>
      ${calRows}
    </table>
    ${calFlagsHtml}
    ${analysis?.calibrationNote ? `<p style="color:#b0bdcc;font-size:.82rem;margin-top:8px">${analysis.calibrationNote}</p>` : ""}
  </div>` : ""}

  <!-- Session performance -->
  ${sessionRows ? `
  <div style="margin-bottom:20px">
    <div style="color:#fbbf24;font-size:11px;font-weight:700;letter-spacing:1px;text-transform:uppercase;margin-bottom:10px">🕐 Session Performance</div>
    <table style="width:100%;border-collapse:collapse;font-size:.85rem">
      <tr style="color:#7c8fa3;font-size:.72rem"><td style="padding:4px 8px">SESSION</td><td style="padding:4px 8px;text-align:right">TRADES</td><td style="padding:4px 8px;text-align:right">WIN RATE</td><td style="padding:4px 8px;text-align:right">AVG R</td><td style="padding:4px 8px">BEST SYMBOL</td></tr>
      ${sessionRows}
    </table>
    ${analysis?.sessionNote ? `<p style="color:#b0bdcc;font-size:.82rem;margin-top:8px">${analysis.sessionNote}</p>` : ""}
  </div>` : ""}

  <!-- Symbol edge report -->
  ${symbolCards ? `
  <div style="margin-bottom:20px">
    <div style="color:#fbbf24;font-size:11px;font-weight:700;letter-spacing:1px;text-transform:uppercase;margin-bottom:12px">📊 Symbol Edge Report</div>
    ${symbolCards}
  </div>` : ""}

  <!-- Consecutive loss/win analysis -->
  <div style="margin-bottom:20px">
    <div style="color:#fbbf24;font-size:11px;font-weight:700;letter-spacing:1px;text-transform:uppercase;margin-bottom:10px">🔥 Streak Analysis</div>
    ${streakHtml}
  </div>

  <!-- Equity curve -->
  ${equityHtml ? `
  <div style="margin-bottom:20px;background:#0f0f1a;border:1px solid #2a2a42;border-radius:10px;padding:14px">
    <div style="color:#fbbf24;font-size:11px;font-weight:700;letter-spacing:1px;text-transform:uppercase;margin-bottom:10px">📈 Equity Curve</div>
    ${equityHtml}
  </div>` : ""}

  <!-- Behavioral insights -->
  ${insightRows ? `
  <div style="margin-bottom:20px">
    <div style="color:#fbbf24;font-size:11px;font-weight:700;letter-spacing:1px;text-transform:uppercase;margin-bottom:10px">💡 Behavioral Insights</div>
    ${insightRows}
  </div>` : ""}

  <!-- Rule changes to test -->
  ${ruleRows ? `
  <div style="background:#0f0f1a;border:1px solid #2a2a42;border-radius:10px;padding:16px;margin-bottom:20px">
    <div style="color:#fbbf24;font-size:11px;font-weight:700;letter-spacing:1px;text-transform:uppercase;margin-bottom:10px">🎯 Rule Changes To Test Next Week</div>
    ${ruleRows}
  </div>` : ""}

  <!-- All fills table -->
  ${entries.length ? `
  <div style="margin-bottom:20px">
    <div style="color:#fbbf24;font-size:11px;font-weight:700;letter-spacing:1px;text-transform:uppercase;margin-bottom:10px">📋 All Round-Trips This Week${entries.length > 30 ? " (first 30)" : ""}</div>
    <table style="width:100%;border-collapse:collapse;font-family:monospace">
      <tr style="color:#566070;font-size:.72rem;border-bottom:1px solid #2a2a42">
        <td style="padding:5px 8px">DATE</td>
        <td style="padding:5px 8px">SYMBOL</td>
        <td style="padding:5px 8px">DIR</td>
        <td style="padding:5px 8px;text-align:center">GRD</td>
        <td style="padding:5px 8px">SESSION</td>
        <td style="padding:5px 8px;text-align:right">P&L</td>
        <td style="padding:5px 8px;text-align:right">R</td>
        <td style="padding:5px 8px">ACCT</td>
      </tr>
      ${fillRows || `<tr><td colspan="8" style="padding:14px;color:#566070;text-align:center">No trades this week.</td></tr>`}
    </table>
  </div>` : ""}

  <!-- Footer -->
  <div style="border-top:1px solid #2a2a42;padding-top:14px;text-align:center;color:#566070;font-size:.72rem;line-height:1.6">
    Generated by KIH Auto-Journal · Powered by Claude AI<br>
    <span style="color:#fbbf24">Faith. Excellence. Impact.</span><br>
    Always confirm on your chart before any trade next week.
  </div>
</div>`;
}

export default async (req) => {
  try {
    const url = new URL(req.url);
    let week = url.searchParams.get("week") || null;
    let email = true;
    if (req.method === "POST") {
      try { const b = await req.json(); week = b.week || week; if (typeof b.email === "boolean") email = b.email; } catch {}
    }
    const result = await runWeeklyJournal(week, email);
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
  schedule: "0 22 * * 5",  // Fridays 22:00 UTC = 5PM CST (end of NY session)
};
