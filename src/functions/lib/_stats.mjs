// ============================================================
// KIH Journal Stats — shared math used by daily/weekly/monthly journals.
//
// Pure functions only — no network, no blobs. Takes enriched round-trip
// rows (the output of fetchClosedTrades in lib/_tradelocker.mjs) and
// turns them into the numbers a professional journal reports:
// expectancy, profit factor, grade calibration, session breakdown,
// streaks, and ASCII equity sparklines.
//
// A "round-trip row" looks like:
//   {
//     positionId, account, accountType, symbol, direction, grade, setup,
//     entry, exit, stopLoss, takeProfit, qty,
//     pnl,            // $ realized on this round-trip (null if unmatched)
//     r,              // pnl expressed in multiples of $ risked (null if unmatched)
//     exitType,       // "tp" | "sl" | "manual" | "unmatched"
//     session,        // "Asian" | "London" | "London/NY Overlap" | "NY Open" | "NY" | "—"
//     holdMin,        // minutes from entry fill to exit fill (null if unmatched)
//     entryAt, exitAt, // ISO strings
//     date,           // YYYY-MM-DD (exit date, what the trade is journaled under)
//     matched         // bool — false means $0/0R placeholder, shown flagged
//   }
// ============================================================

// ---- Session derivation from a UTC hour (0-23) ----
// Standard institutional session windows. These are UTC-fixed; they do NOT
// shift with US daylight saving (only the CDT/CST *label* in the docs shifts).
//   Asian:            22:00 - 06:59 UTC
//   London:           07:00 - 11:59 UTC
//   London/NY Overlap:12:00 - 15:59 UTC
//   NY Open:          12:30 - 14:29 UTC  (first 2h of NY cash session, inside overlap)
//   NY (late):        16:00 - 21:59 UTC
export function sessionForUtcHour(hourUtc, minuteUtc = 0) {
  const h = ((hourUtc % 24) + 24) % 24;
  const mins = h * 60 + (minuteUtc || 0);
  if (mins >= 12 * 60 + 30 && mins < 14 * 60 + 30) return "NY Open";
  if (mins >= 12 * 60 && mins < 16 * 60) return "London/NY Overlap";
  if (mins >= 7 * 60 && mins < 12 * 60) return "London";
  if (mins >= 16 * 60 && mins < 22 * 60) return "NY";
  return "Asian";
}

export function sessionForDate(d) {
  if (!d) return "—";
  const dt = d instanceof Date ? d : new Date(d);
  if (isNaN(dt.getTime())) return "—";
  return sessionForUtcHour(dt.getUTCHours(), dt.getUTCMinutes());
}

// ---- Basic aggregate stats over a set of round-trip rows ----
// Only rows with matched === true and a non-null pnl/r count toward
// win-rate/expectancy math; unmatched rows are surfaced separately so
// they're visible without corrupting the real numbers.
export function basicStats(rows) {
  const matched = rows.filter(r => r.matched && r.pnl != null);
  const unmatched = rows.filter(r => !r.matched || r.pnl == null);

  const n = matched.length;
  const wins = matched.filter(r => r.pnl > 0);
  const losses = matched.filter(r => r.pnl < 0);
  const flats = matched.filter(r => r.pnl === 0);

  const winRate = n ? +(wins.length / n * 100).toFixed(1) : 0;
  const lossRate = n ? +(losses.length / n * 100).toFixed(1) : 0;

  const grossWin = wins.reduce((a, r) => a + r.pnl, 0);
  const grossLoss = Math.abs(losses.reduce((a, r) => a + r.pnl, 0));
  const profitFactor = grossLoss > 0 ? +(grossWin / grossLoss).toFixed(2) : (grossWin > 0 ? Infinity : 0);

  const avgWinR = wins.length ? wins.reduce((a, r) => a + (r.r || 0), 0) / wins.length : 0;
  const avgLossR = losses.length ? Math.abs(losses.reduce((a, r) => a + (r.r || 0), 0) / losses.length) : 0;
  const avgWinD = wins.length ? grossWin / wins.length : 0;
  const avgLossD = losses.length ? grossLoss / losses.length : 0;

  // Expectancy in R: (WinRate × AvgWinR) - (LossRate × AvgLossR)
  const expectancyR = +(((winRate / 100) * avgWinR) - ((lossRate / 100) * avgLossR)).toFixed(2);
  const avgR = n ? +(matched.reduce((a, r) => a + (r.r || 0), 0) / n).toFixed(2) : 0;

  const totalPnl = +matched.reduce((a, r) => a + r.pnl, 0).toFixed(2);

  const sorted = [...matched].sort((a, b) => (b.pnl || 0) - (a.pnl || 0));
  const largestWinner = sorted[0]?.pnl > 0 ? sorted[0] : null;
  const largestLoser = sorted[sorted.length - 1]?.pnl < 0 ? sorted[sorted.length - 1] : null;

  return {
    n, wins: wins.length, losses: losses.length, flats: flats.length,
    winRate, lossRate, profitFactor,
    avgWinR: +avgWinR.toFixed(2), avgLossR: +avgLossR.toFixed(2),
    avgWinD: +avgWinD.toFixed(2), avgLossD: +avgLossD.toFixed(2),
    expectancyR, avgR, totalPnl,
    largestWinner, largestLoser,
    unmatchedCount: unmatched.length,
    unmatched,
  };
}

// ---- Grade calibration table ----
// Tells you whether your own grading is honest: does A+ actually win more
// than A, does A win more than B+, etc. "shouldBe" is a fixed institutional
// rule of thumb, not derived from the data.
const SHOULD_BE_WR = { "A+": 70, "A": 60, "B+": 50, "B": 40, "C": 30 };
const GRADE_ORDER = ["A+", "A", "B+", "B", "C"];

export function gradeCalibration(rows) {
  const matched = rows.filter(r => r.matched && r.pnl != null);
  const byGrade = {};
  for (const g of GRADE_ORDER) byGrade[g] = { grade: g, trades: 0, wins: 0, sumR: 0 };
  for (const r of matched) {
    const g = r.grade && byGrade[r.grade] ? r.grade : null;
    if (!g) continue;
    byGrade[g].trades++;
    if (r.pnl > 0) byGrade[g].wins++;
    byGrade[g].sumR += (r.r || 0);
  }
  const table = GRADE_ORDER
    .map(g => byGrade[g])
    .filter(d => d.trades > 0)
    .map(d => ({
      grade: d.grade,
      trades: d.trades,
      winRate: +(d.wins / d.trades * 100).toFixed(0),
      avgR: +(d.sumR / d.trades).toFixed(2),
      shouldBeWR: SHOULD_BE_WR[d.grade],
      meetsBar: (d.wins / d.trades * 100) >= SHOULD_BE_WR[d.grade],
    }));

  // Flag mis-calibration: a lower grade out-winning a higher grade.
  const flags = [];
  for (let i = 0; i < table.length - 1; i++) {
    for (let j = i + 1; j < table.length; j++) {
      if (table[j].winRate > table[i].winRate) {
        flags.push(`${table[j].grade} (${table[j].winRate}% WR) is winning more than ${table[i].grade} (${table[i].winRate}% WR) — grading needs recalibration.`);
      }
    }
  }
  table.filter(d => !d.meetsBar).forEach(d => {
    flags.push(`${d.grade} is winning ${d.winRate}%, below the ${d.shouldBeWR}% bar — you may be over-grading these setups.`);
  });

  return { table, flags };
}

// ---- Session performance breakdown ----
export function sessionBreakdown(rows) {
  const matched = rows.filter(r => r.matched && r.pnl != null);
  const bySession = {};
  for (const r of matched) {
    const s = r.session || "—";
    if (!bySession[s]) bySession[s] = { session: s, trades: 0, wins: 0, sumR: 0, bySymbol: {} };
    const b = bySession[s];
    b.trades++;
    if (r.pnl > 0) b.wins++;
    b.sumR += (r.r || 0);
    b.bySymbol[r.symbol] = (b.bySymbol[r.symbol] || 0) + 1;
  }
  return Object.values(bySession)
    .map(b => ({
      session: b.session,
      trades: b.trades,
      winRate: +(b.wins / b.trades * 100).toFixed(0),
      avgR: +(b.sumR / b.trades).toFixed(2),
      bestSymbol: Object.entries(b.bySymbol).sort((a, b2) => b2[1] - a[1])[0]?.[0] || "—",
    }))
    .sort((a, b) => b.trades - a.trades);
}

// ---- Symbol edge report ----
export function symbolBreakdown(rows, overTradeCap = 3) {
  const matched = rows.filter(r => r.matched && r.pnl != null);
  const bySymbol = {};
  for (const r of matched) {
    const s = r.symbol || "UNKNOWN";
    if (!bySymbol[s]) bySymbol[s] = { symbol: s, trades: [], grades: {}, bySession: {} };
    bySymbol[s].trades.push(r);
    bySymbol[s].grades[r.grade || "—"] = (bySymbol[s].grades[r.grade || "—"] || 0) + 1;
    bySymbol[s].bySession[r.session || "—"] = (bySymbol[s].bySession[r.session || "—"] || 0) + 1;
  }
  return Object.values(bySymbol).map(b => {
    const n = b.trades.length;
    const wins = b.trades.filter(r => r.pnl > 0).length;
    const sumR = b.trades.reduce((a, r) => a + (r.r || 0), 0);
    const sumHold = b.trades.reduce((a, r) => a + (r.holdMin || 0), 0);
    const bestSession = Object.entries(b.bySession).sort((a, c) => c[1] - a[1])[0]?.[0] || "—";
    return {
      symbol: b.symbol,
      trades: n,
      winRate: +(wins / n * 100).toFixed(0),
      avgR: +(sumR / n).toFixed(2),
      avgHoldMin: Math.round(sumHold / n),
      bestSession,
      gradeDistribution: b.grades,
      overTraded: n > overTradeCap,
    };
  }).sort((a, b) => b.trades - a.trades);
}

// ---- Consecutive win/loss streak detection (chronological order required) ----
export function streaks(rowsChronological) {
  const matched = rowsChronological.filter(r => r.matched && r.pnl != null);
  let cur = 0, curType = null;
  let longestLoss = 0, longestWin = 0;
  let runLoss = 0, runWin = 0;
  const lossRun = []; // rows in the current/most-recent losing run, for pattern detection
  let trackingLossRun = [];
  let worstLossRun = [];

  for (const r of matched) {
    const isWin = r.pnl > 0;
    if (isWin) {
      runWin++; runLoss = 0;
      if (trackingLossRun.length > worstLossRun.length) worstLossRun = trackingLossRun;
      trackingLossRun = [];
    } else if (r.pnl < 0) {
      runLoss++; runWin = 0;
      trackingLossRun.push(r);
    } else {
      runWin = 0; runLoss = 0;
      if (trackingLossRun.length > worstLossRun.length) worstLossRun = trackingLossRun;
      trackingLossRun = [];
    }
    longestWin = Math.max(longestWin, runWin);
    longestLoss = Math.max(longestLoss, runLoss);
  }
  if (trackingLossRun.length > worstLossRun.length) worstLossRun = trackingLossRun;

  // Current streak = run at the END of the (chronological) list.
  if (matched.length) {
    const last = matched[matched.length - 1];
    curType = last.pnl > 0 ? "win" : last.pnl < 0 ? "loss" : "flat";
    cur = 1;
    for (let i = matched.length - 2; i >= 0; i--) {
      const r = matched[i];
      const t = r.pnl > 0 ? "win" : r.pnl < 0 ? "loss" : "flat";
      if (t === curType) cur++; else break;
    }
  }

  // Pattern detection in the worst losing run: most common grade/session/symbol.
  const mostCommon = (arr, key) => {
    const counts = {};
    arr.forEach(r => { const v = r[key] || "—"; counts[v] = (counts[v] || 0) + 1; });
    const sorted = Object.entries(counts).sort((a, b) => b[1] - a[1]);
    return sorted[0]?.[0] || "—";
  };

  return {
    current: { type: curType, length: cur },
    longestWinStreak: longestWin,
    longestLossStreak: longestLoss,
    worstLossRun: {
      length: worstLossRun.length,
      grade: worstLossRun.length ? mostCommon(worstLossRun, "grade") : null,
      session: worstLossRun.length ? mostCommon(worstLossRun, "session") : null,
      symbol: worstLossRun.length ? mostCommon(worstLossRun, "symbol") : null,
    },
  };
}

// ---- Max drawdown day (largest single-day negative P&L) within a set of rows ----
export function maxDrawdownDay(rows) {
  const byDate = {};
  for (const r of rows) {
    if (!r.matched || r.pnl == null) continue;
    byDate[r.date] = (byDate[r.date] || 0) + r.pnl;
  }
  let worstDate = null, worstPnl = 0;
  for (const [date, pnl] of Object.entries(byDate)) {
    if (pnl < worstPnl) { worstPnl = pnl; worstDate = date; }
  }
  return worstDate ? { date: worstDate, pnl: +worstPnl.toFixed(2) } : null;
}

// ---- ASCII sparkline for an equity series ----
// values: array of numbers (e.g. daily closing balances). Returns a string
// of block characters scaled to the series' own min/max.
const SPARK_CHARS = "▁▂▃▄▅▆▇█";
export function sparkline(values) {
  const v = values.filter(x => x != null && !isNaN(x));
  if (!v.length) return "";
  const min = Math.min(...v), max = Math.max(...v);
  const range = max - min;
  if (range === 0) return SPARK_CHARS[0].repeat(v.length);
  return v.map(x => {
    const idx = Math.round(((x - min) / range) * (SPARK_CHARS.length - 1));
    return SPARK_CHARS[Math.max(0, Math.min(SPARK_CHARS.length - 1, idx))];
  }).join("");
}

// ---- Grade accuracy: did today's/this-period's A-grades actually win? ----
export function gradeAccuracy(rows) {
  const matched = rows.filter(r => r.matched && r.pnl != null);
  const byGrade = {};
  for (const r of matched) {
    const g = r.grade || "—";
    byGrade[g] = byGrade[g] || { trades: 0, wins: 0 };
    byGrade[g].trades++;
    if (r.pnl > 0) byGrade[g].wins++;
  }
  return Object.entries(byGrade).map(([grade, d]) => ({
    grade, trades: d.trades, wins: d.wins,
    winRate: +(d.wins / d.trades * 100).toFixed(0),
  }));
}

// ---- Setup-type breakdown (which setup/strategy tag earned the most R) ----
export function setupBreakdown(rows) {
  const matched = rows.filter(r => r.matched && r.pnl != null);
  const bySetup = {};
  for (const r of matched) {
    const s = r.setup || "unlabeled";
    if (!bySetup[s]) bySetup[s] = { setup: s, trades: 0, wins: 0, sumR: 0, sumPnl: 0 };
    const b = bySetup[s];
    b.trades++;
    if (r.pnl > 0) b.wins++;
    b.sumR += (r.r || 0);
    b.sumPnl += r.pnl;
  }
  return Object.values(bySetup)
    .map(b => ({
      setup: b.setup,
      trades: b.trades,
      winRate: +(b.wins / b.trades * 100).toFixed(0),
      avgR: +(b.sumR / b.trades).toFixed(2),
      totalR: +b.sumR.toFixed(2),
      totalPnl: +b.sumPnl.toFixed(2),
    }))
    .sort((a, b) => b.totalR - a.totalR);
}

export { GRADE_ORDER };
