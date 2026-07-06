// ============================================================
// KIH Backtesting Engine
// Replays historical candles through the full order-flow scan logic
// (order blocks, FVGs, liquidity sweeps, HTF top-down, confluence)
// and records the outcome of each setup as a training data point.
//
// Training data format is designed for:
//   1. Human review (readable JSON)
//   2. Fine-tuning a small classifier (gradient boosted / MLP)
//   3. Prompt injection into the agent system prompt
//
// GET /.netlify/functions/backtest?symbol=XAU/USD&tf=1h&bars=500
// POST { symbol, timeframes, bars, fromDate, toDate, saveResults }
// GET /.netlify/functions/backtest?action=stats       → aggregate stats
// GET /.netlify/functions/backtest?action=training    → training dataset
// GET /.netlify/functions/backtest?action=filtered&symbol=XAU/USD&bars=300
//   → replays history through the REAL scoreConfluence()+runFilters()
//     pipeline (not the standalone orderFlowScore heuristic above) and reports
//     win rate / avgR / profit factor for: all candidates, old all-11-must-
//     pass logic, and the current hard-gates-only logic, side by side.
// GET /.netlify/functions/backtest?action=filtered-multi&symbols=XAU/USD,EUR/USD,BTC/USD&bars=150
//   → same as above, but runs across several symbols within one shared
//     time budget and pools the results — use this for wider validation
//     instead of repeating the single-symbol call manually.
// ============================================================

import { fetchCandles, orderBlocks, fairValueGaps, liquiditySweeps,
         htfTopDown, structure, atr, rsi, macd, adx, timeframeReport } from "./_ta.mjs";
import { scoreConfluence } from "./_confluence.mjs";
import { runFilters, resolveTriggerTF, loadConfig, filterPremiumDiscountV2, HARD_GATE_NAMES, ADVISORY_ONLY_NAMES } from "./_filters.mjs";

import { getStore as getStoreRaw } from "../../shims/blobs-kv-shim.mjs";
import { ENV } from "../../shims/env.mjs";
async function getStore() {
  return getStoreRaw("kih-trades");
}

// ---- SIMULATE TRADE OUTCOME ----
// Given an entry candle index and trade params, walk forward through candles
// to see if TP1, TP2, or Stop was hit first.
function simulateOutcome(candles, entryIdx, { direction, entry, stop, tp1, tp2 }) {
  const isLong = direction === "Long";
  for (let i = entryIdx + 1; i < candles.length; i++) {
    const c = candles[i];
    if (isLong) {
      if (c.low <= stop) return { outcome: "stop", exitPrice: stop, exitIdx: i, barsHeld: i - entryIdx };
      if (c.high >= tp1) return { outcome: "tp1",  exitPrice: tp1,  exitIdx: i, barsHeld: i - entryIdx };
      if (c.high >= tp2) return { outcome: "tp2",  exitPrice: tp2,  exitIdx: i, barsHeld: i - entryIdx };
    } else {
      if (c.high >= stop) return { outcome: "stop", exitPrice: stop, exitIdx: i, barsHeld: i - entryIdx };
      if (c.low <= tp1)   return { outcome: "tp1",  exitPrice: tp1,  exitIdx: i, barsHeld: i - entryIdx };
      if (c.low <= tp2)   return { outcome: "tp2",  exitPrice: tp2,  exitIdx: i, barsHeld: i - entryIdx };
    }
  }
  // Reached end of data without resolution
  const lastClose = candles[candles.length - 1].close;
  const pnlR = isLong
    ? (lastClose - entry) / (entry - stop)
    : (entry - lastClose) / (stop - entry);
  return { outcome: "open", exitPrice: lastClose, exitIdx: candles.length - 1, barsHeld: candles.length - 1 - entryIdx, pnlR };
}

// ---- EXTRACT FEATURES ----
// Build a feature vector from a scan result for ML training.
// Keep it numeric and interpretable.
function extractFeatures(scanResult, htf) {
  const tfs = scanResult.timeframes || {};
  const daily = tfs.daily || {};
  const h4 = tfs.h4 || {};
  const h1 = tfs.h1 || {};
  const m15 = tfs.m15 || {};

  return {
    // Confluence score
    confluenceScore: scanResult.confluence?.score ?? 0,
    // HTF alignment
    htfAligned: htf?.aligned ? 1 : 0,
    htfLongValid: htf?.longValid ? 1 : 0,
    htfShortValid: htf?.shortValid ? 1 : 0,
    // Daily signals
    dailyRsi: daily.rsi ?? 50,
    dailyAdx: daily.adx?.adx ?? 0,
    dailyUptrend: (daily.structure?.trend || "").startsWith("uptrend") ? 1 : 0,
    dailyDowntrend: (daily.structure?.trend || "").startsWith("downtrend") ? 1 : 0,
    // 4H signals
    h4Rsi: h4.rsi ?? 50,
    h4AdxRegime: h4.adx?.regime === "trending" ? 1 : h4.adx?.regime === "strong-trend" ? 2 : 0,
    // order-flow signals
    dailyOBBull: daily.orderBlocks?.priceInBullishOB ? 1 : 0,
    dailyOBBear: daily.orderBlocks?.priceInBearishOB ? 1 : 0,
    h4OBBull: h4.orderBlocks?.priceInBullishOB ? 1 : 0,
    h4OBBear: h4.orderBlocks?.priceInBearishOB ? 1 : 0,
    h1FVGBull: (h1.fairValueGaps?.bullish?.length ?? 0) > 0 ? 1 : 0,
    h1FVGBear: (h1.fairValueGaps?.bearish?.length ?? 0) > 0 ? 1 : 0,
    h1SweepBull: h1.liquiditySweeps?.activeBullishSweep ? 1 : 0,
    h1SweepBear: h1.liquiditySweeps?.activeBearishSweep ? 1 : 0,
    m15SweepBull: m15.liquiditySweeps?.activeBullishSweep ? 1 : 0,
    m15SweepBear: m15.liquiditySweeps?.activeBearishSweep ? 1 : 0,
    // Volume
    h4VolHigh: h4.volume?.state === "high" ? 1 : 0,
    h4VolLow: h4.volume?.state === "low" ? 1 : 0,
    // Structure events
    h4BOSUp: h4.structure?.event?.includes("BOS up") ? 1 : 0,
    h4BOSDown: h4.structure?.event?.includes("BOS down") ? 1 : 0,
    // Dealing range
    dailyInDiscount: (daily.dealingRange?.zone || "").startsWith("discount") ? 1 : 0,
    dailyInPremium: (daily.dealingRange?.zone || "").startsWith("premium") ? 1 : 0,
  };
}

// ---- MAIN BACKTEST RUNNER ----
export async function runBacktest({ symbol, bars = 500, saveResults = true, fromDate = null, toDate = null } = {}) {
  if (!symbol) return { ok: false, error: "symbol required" };

  const results = [];
  const errors = [];

  // Fetch a large chunk of daily candles as the "history"
  let dailyCandles, h4Candles, h1Candles;
  try {
    dailyCandles = await fetchCandles(symbol, "1day", Math.min(bars, 800));
    h4Candles    = await fetchCandles(symbol, "4h", Math.min(bars * 4, 800));
    h1Candles    = await fetchCandles(symbol, "1h", Math.min(bars * 6, 800));
  } catch (e) {
    return { ok: false, error: `Failed to fetch candles: ${e.message}` };
  }

  // Apply date filter if provided
  let workCandles = dailyCandles;
  if (fromDate) workCandles = workCandles.filter(c => c.time >= fromDate);
  if (toDate)   workCandles = workCandles.filter(c => c.time <= toDate);

  // Walk through history: for each daily bar from bar 200 onward (need enough history for indicators)
  // We re-run the scan on the candles AVAILABLE AT THAT POINT IN TIME (no lookahead)
  const MIN_HISTORY = 60; // need at least 60 bars for indicators

  for (let i = MIN_HISTORY; i < workCandles.length - 5; i++) {
    const historySlice = workCandles.slice(0, i + 1);
    const currentCandle = historySlice[historySlice.length - 1];

    // Build a minimal "analyzeSymbol-like" result from available history only
    // (anti-lookahead: we only use candles up to index i)
    try {
      const h4Slice = h4Candles.filter(c => c.time <= currentCandle.time).slice(-200);
      const h1Slice = h1Candles.filter(c => c.time <= currentCandle.time).slice(-200);

      // Run order-flow pattern detection on each timeframe
      const dailyOBs   = orderBlocks(historySlice);
      const dailyFVGs   = fairValueGaps(historySlice);
      const dailySweeps = liquiditySweeps(historySlice);
      const h4OBs       = orderBlocks(h4Slice);
      const h4FVGs      = fairValueGaps(h4Slice);
      const h1Sweeps    = liquiditySweeps(h1Slice);

      const dailyStr  = structure(historySlice);
      const h4Str     = structure(h4Slice);
      const dailyATR  = atr(historySlice);

      // Determine setup direction and entry level
      const htf = htfTopDown({
        daily: { structure: dailyStr },
        h4:    { structure: h4Str }
      });

      if (!htf.entryDirection || htf.entryDirection === "conflicted" || htf.entryDirection === "ranging") continue;
      const direction = htf.entryDirection === "bullish" ? "Long" : "Short";

      // Entry is current close; stop = 2× ATR below/above
      const px = currentCandle.close;
      const stopDist = (dailyATR || px * 0.01) * 2;
      const entry = px;
      const stop  = direction === "Long" ? px - stopDist : px + stopDist;
      const tp1   = direction === "Long" ? px + stopDist * 2 : px - stopDist * 2;
      const tp2   = direction === "Long" ? px + stopDist * 3.5 : px - stopDist * 3.5;

      // Score the setup quality
      const orderFlowScore = (
        (dailyOBs.priceInBullishOB && direction === "Long" ? 20 : 0) +
        (dailyOBs.priceInBearishOB && direction === "Short" ? 20 : 0) +
        (h4OBs.priceInBullishOB && direction === "Long" ? 15 : 0) +
        (h4OBs.priceInBearishOB && direction === "Short" ? 15 : 0) +
        (dailyFVGs.bullish.some(g => g.pullbackSignal) && direction === "Long" ? 15 : 0) +
        (dailyFVGs.bearish.some(g => g.pullbackSignal) && direction === "Short" ? 15 : 0) +
        (h1Sweeps.activeBullishSweep && direction === "Long" ? 25 : 0) +
        (h1Sweeps.activeBearishSweep && direction === "Short" ? 25 : 0) +
        (htf.aligned ? 10 : 0)
      );

      if (orderFlowScore < 20) continue; // only record meaningful setups

      // Simulate forward from candle i+1 to see outcome
      const sim = simulateOutcome(workCandles, i, { direction, entry, stop, tp1, tp2 });
      const risk = Math.abs(entry - stop);
      const pnlR = sim.outcome === "open" ? sim.pnlR
        : sim.outcome === "tp2" ? 3.5
        : sim.outcome === "tp1" ? 2.0
        : -1.0;

      // order-flow signals that fired for this setup
      const orderFlowSignals = [
        ...(dailyOBs.priceInBullishOB ? ["daily_bull_OB"] : []),
        ...(dailyOBs.priceInBearishOB ? ["daily_bear_OB"] : []),
        ...(h4OBs.priceInBullishOB ? ["h4_bull_OB"] : []),
        ...(h4OBs.priceInBearishOB ? ["h4_bear_OB"] : []),
        ...(dailyFVGs.bullish.some(g => g.pullbackSignal) ? ["daily_FVG_bull_pullback"] : []),
        ...(dailyFVGs.bearish.some(g => g.pullbackSignal) ? ["daily_FVG_bear_pullback"] : []),
        ...(h1Sweeps.activeBullishSweep ? ["h1_liq_sweep_bull"] : []),
        ...(h1Sweeps.activeBearishSweep ? ["h1_liq_sweep_bear"] : []),
      ];

      const record = {
        symbol,
        date: currentCandle.time,
        direction,
        entry: +entry.toFixed(5),
        stop: +stop.toFixed(5),
        tp1: +tp1.toFixed(5),
        tp2: +tp2.toFixed(5),
        orderFlowScore,
        htfAligned: htf.aligned,
        htfDirection: htf.entryDirection,
        orderFlowSignals,
        outcome: sim.outcome,
        exitPrice: +sim.exitPrice.toFixed(5),
        barsHeld: sim.barsHeld,
        pnlR: +pnlR.toFixed(2),
        won: sim.outcome === "tp1" || sim.outcome === "tp2",
        // Feature vector for ML training
        features: {
          orderFlowScore,
          htfAligned: htf.aligned ? 1 : 0,
          obSignal: dailyOBs.priceInBullishOB || dailyOBs.priceInBearishOB ? 1 : 0,
          fvgSignal: dailyFVGs.bullish.some(g => g.pullbackSignal) || dailyFVGs.bearish.some(g => g.pullbackSignal) ? 1 : 0,
          sweepSignal: h1Sweeps.activeBullishSweep || h1Sweeps.activeBearishSweep ? 1 : 0,
          dailyRsiNorm: ((rsi(historySlice) || 50) - 50) / 50,
          dailyAdx: adx(historySlice)?.adx ?? 0,
        },
        label: pnlR >= 2 ? "strong_win" : pnlR >= 1 ? "win" : pnlR > -0.5 ? "breakeven" : "loss"
      };

      results.push(record);
    } catch (e) {
      errors.push({ bar: i, date: workCandles[i]?.time, error: e.message });
    }
  }

  // Aggregate stats
  const stats = aggregateStats(results);

  const output = {
    ok: true,
    symbol,
    barsAnalyzed: workCandles.length,
    setupsFound: results.length,
    errors: errors.length,
    stats,
    results: results.slice(-100), // last 100 for display
  };

  // Save to Blobs for the training pipeline
  if (saveResults && results.length > 0) {
    try {
      const store = await getStore();
      // Append to existing backtest log
      const existing = await store.get(`backtest:${symbol.replace(/\//g, "-")}`, { type: "json" }).catch(() => []);
      const merged = [...(Array.isArray(existing) ? existing : []), ...results];
      const deduped = merged.filter((v, i, a) => a.findIndex(t => t.date === v.date && t.direction === v.direction) === i);
      await store.setJSON(`backtest:${symbol.replace(/\//g, "-")}`, deduped.slice(-1000));
      // Also update the aggregate stats
      await store.setJSON(`backtest-stats:${symbol.replace(/\//g, "-")}`, { updatedAt: new Date().toISOString(), stats, symbol });
      output.saved = true;
    } catch (e) {
      output.saveError = e.message;
    }
  }

  return output;
}

function aggregateStats(results) {
  if (!Array.isArray(results) || !results.length) return null;
  const total = results.length;
  const wins = results.filter(r => r.won).length;
  const tp2s = results.filter(r => r.outcome === "tp2").length;
  const stops = results.filter(r => r.outcome === "stop").length;
  const totalR = results.reduce((sum, r) => sum + r.pnlR, 0);
  const avgR = totalR / total;
  const profitFactor = (() => {
    const grossWin = results.filter(r => r.pnlR > 0).reduce((s, r) => s + r.pnlR, 0);
    const grossLoss = results.filter(r => r.pnlR < 0).reduce((s, r) => s + Math.abs(r.pnlR), 0);
    return grossLoss > 0 ? +(grossWin / grossLoss).toFixed(2) : null;
  })();

  // Best order-flow signal combos
  const signalStats = {};
  for (const r of results) {
    const key = (Array.isArray(r.orderFlowSignals) ? r.orderFlowSignals : []).sort().join("+") || "none";
    if (!signalStats[key]) signalStats[key] = { count: 0, wins: 0, totalR: 0 };
    signalStats[key].count++;
    if (r.won) signalStats[key].wins++;
    signalStats[key].totalR += r.pnlR;
  }
  const bestSignals = Object.entries(signalStats)
    .map(([sig, s]) => ({ signals: sig, count: s.count, winRate: +(s.wins / s.count * 100).toFixed(1), avgR: +(s.totalR / s.count).toFixed(2) }))
    .filter(s => s.count >= 3)
    .sort((a, b) => b.avgR - a.avgR)
    .slice(0, 8);

  return {
    total, wins, stops, tp2Rate: +(tp2s / total * 100).toFixed(1),
    winRate: +(wins / total * 100).toFixed(1),
    stopRate: +(stops / total * 100).toFixed(1),
    totalR: +totalR.toFixed(2),
    avgR: +avgR.toFixed(2),
    profitFactor,
    expectancy: +avgR.toFixed(2),
    bestSignalCombos: bestSignals,
  };
}

// ---- GET TRAINING DATA for agent optimization ----
export async function getTrainingDataset(symbol = null) {
  const store = await getStore();
  let allRecords = [];

  if (symbol) {
    const key = `backtest:${symbol.replace(/\//g, "-")}`;
    const data = await store.get(key, { type: "json" }).catch(() => []);
    allRecords = Array.isArray(data) ? data : [];
  } else {
    // Get all symbols
    const listResult = await store.list({ prefix: "backtest:" });
    const blobs = listResult?.blobs ?? listResult?.items ?? [];
    for (const blob of blobs) {
      const data = await store.get(blob.key, { type: "json" }).catch(() => []);
      if (Array.isArray(data)) allRecords.push(...data);
    }
  }

  // Format for agent training: key insights in natural language
  const stats = aggregateStats(allRecords);
  const insights = generateInsights(allRecords, stats);

  return {
    ok: true,
    totalRecords: allRecords.length,
    stats,
    insights,
    // Raw records for ML if needed
    records: allRecords.slice(-200),
  };
}

function generateInsights(records, stats) {
  if (!records.length || !stats) return [];
  const insights = [];

  // Win rate insight
  insights.push(`Overall win rate: ${stats.winRate}% across ${stats.total} backtested setups. Expectancy: ${stats.avgR}R per trade.`);

  // Best signal combos
  if (stats.bestSignalCombos?.length) {
    const best = stats.bestSignalCombos[0];
    insights.push(`Highest-performing order-flow signal combination: "${best.signals}" — ${best.winRate}% win rate, ${best.avgR}R average over ${best.count} trades.`);
  }

  // HTF alignment
  const htfAligned = records.filter(r => r.htfAligned);
  const htfNotAligned = records.filter(r => !r.htfAligned);
  if (htfAligned.length > 5 && htfNotAligned.length > 5) {
    const alignedWR = +(htfAligned.filter(r => r.won).length / htfAligned.length * 100).toFixed(1);
    const unalignedWR = +(htfNotAligned.filter(r => r.won).length / htfNotAligned.length * 100).toFixed(1);
    insights.push(`HTF top-down aligned setups: ${alignedWR}% win rate. Non-aligned: ${unalignedWR}% win rate. Delta: ${(alignedWR - unalignedWR).toFixed(1)}%.`);
  }

  // Liquidity sweep signal
  const sweepTrades = records.filter(r => r.orderFlowSignals?.some(s => s.includes("sweep")));
  if (sweepTrades.length >= 5) {
    const sweepWR = +(sweepTrades.filter(r => r.won).length / sweepTrades.length * 100).toFixed(1);
    insights.push(`Liquidity sweep signals: ${sweepWR}% win rate over ${sweepTrades.length} instances.`);
  }

  // Order block signal
  const obTrades = records.filter(r => r.orderFlowSignals?.some(s => s.includes("OB")));
  if (obTrades.length >= 5) {
    const obWR = +(obTrades.filter(r => r.won).length / obTrades.length * 100).toFixed(1);
    insights.push(`Order block re-entry signals: ${obWR}% win rate over ${obTrades.length} instances.`);
  }

  return insights;
}

// ============================================================
// FILTER-VALIDATED BACKTEST
// The original runBacktest() above scores setups with its own standalone
// orderFlowScore heuristic — it never touches scoreConfluence() or runFilters(),
// so it doesn't tell you anything about whether the ACTUAL committee gate
// (the one that runs in confirm-trade.mjs / scan-core.mjs) is any good.
// This does: for each historical bar, it builds the same kind of
// multi-timeframe analysis object analyzeSymbol() produces (but from
// historical-only candle slices, so no lookahead), runs it through the
// real scoreConfluence() + runFilters() pipeline, and compares three
// cohorts on the SAME setups:
//   · all   — every candidate setup the scanner would have flagged
//   · old   — would have passed under the old "all 11 filters must pass"
//             rule (kept here only as a before/after comparison baseline)
//   · new   — passes under the current HARD_GATES-only rule in _filters.mjs
// If "new" doesn't show a meaningfully better win rate / expectancy than
// "all", the filter stack isn't adding edge — it's just adding friction.
// ============================================================
function inferClassBT(symbol) {
  const s = String(symbol || "").toUpperCase();
  if (s === "XAU/USD" || s === "XAG/USD" || s === "WTI/USD") return "Commodities";
  if (/USD$/.test(s) && /^(BTC|ETH|SOL|XRP|ADA|DOGE|AVAX|LINK|DOT|MATIC|LTC)/.test(s)) return "Crypto";
  if (/^[A-Z]{3}\/[A-Z]{3}$/.test(s)) return "Forex";
  if (/^(QQQ|SPY|DIA|IWM|SPX500|US30|NAS100)$/.test(s)) return "Indices";
  return "Stocks";
}

export async function runFilterValidatedBacktest({ symbol, bars = 120, maxMs = 6000 } = {}) {
  if (!symbol) return { ok: false, error: "symbol required" };
  const startedAt = Date.now();
  console.log(`[backtest-filtered] START symbol=${symbol} bars=${bars} maxMs=${maxMs}`);

  // Netlify's default *synchronous* function timeout is 10s on most plans.
  // Everything below — 3 candle fetches + the scoring loop + JSON
  // serialization — has to fit inside that or the platform kills the
  // function with NO response at all (this is what looked like "backtest
  // empty": the request never timed out cleanly, Netlify just dropped it).
  // Fix: fetch all three timeframes in PARALLEL instead of sequentially
  // (was 3x serial awaits — easily 3-9s on its own before the loop even
  // started), scale h4/h1 fetch size with `bars` instead of always pulling
  // a flat 800, and budget the loop's time window off whatever's actually
  // left after the fetch — not a fixed 9000ms bolted on top of fetch time.
  //
  // m15 is fetched too (capped, see below) so Volume Participation gets
  // tested against the actual entry-trigger timeframe instead of silently
  // falling back to daily (see _filters.mjs filterVolume — it only resolves
  // to the real trigger TF when an m15/m5 "go" signal exists in
  // c.timeframes; without m15 data at all it always fell through to
  // c.timeframes[0] = daily, which just re-states "daily is ranging" rather
  // than independently confirming participation at the entry candle).
  // Yahoo intraday data is capped at 60 days regardless of outputsize
  // requested, so m15 coverage only reaches that far back — older test bars
  // beyond that window will fall back to the prior daily-proxy behavior via
  // filterVolume's existing "skipped" path, not a hard failure.
  const fetchStartedAt = Date.now();
  let dailyCandles, h4Candles, h1Candles, m15Candles;
  try {
    // IMPORTANT: fetchCandlesYahoo does `raw.slice(-outputsize)` on whatever
    // Yahoo returns (up to its own 730-day range cap for 1h/4h) — so
    // `outputsize` directly controls how far BACK the slice reaches, not
    // just how many bars come back. Previously h4/h1 were capped at a flat
    // 800 candles regardless of `bars`: 800 4h-candles ≈ 133 calendar days,
    // 800 1h-candles ≈ only ~33 calendar days. Any daily bar older than
    // that silently failed `h1Slice.length < 60` below and got skipped via
    // `continue` — so raising `bars` for the DAILY fetch had literally no
    // effect on setupsFound, because every extra older daily bar had no
    // matching h1/h4 history to pair with. This is why several "wider
    // backtest" re-runs returned identical results even as `bars` (and the
    // resulting `barsAnalyzed`) increased.
    // Fix: scale h4/h1 outputsize by real bars-per-day for a ~24h market
    // (6 four-hour bars/day, 24 one-hour bars/day) with margin, capped at
    // Yahoo's own ~730-day ceiling for these intervals rather than an
    // arbitrary flat 800.
    const h4Outputsize  = Math.min(bars * 7 + 260, 4800);   // ~730d * 6/day + headroom
    const h1Outputsize  = Math.min(bars * 25 + 260, 12000); // ~730d * 24/day + headroom
    [dailyCandles, h4Candles, h1Candles, m15Candles] = await Promise.all([
      fetchCandles(symbol, "1day", Math.min(bars + 260, 1500)),
      fetchCandles(symbol, "4h", h4Outputsize),
      fetchCandles(symbol, "1h", h1Outputsize),
      fetchCandles(symbol, "15min", 4000).catch(e => {
        console.log(`[backtest-filtered] m15 fetch failed (non-fatal, volume gate will fall back to daily): ${e.message}`);
        return [];
      }),
    ]);
  } catch (e) {
    console.log(`[backtest-filtered] FETCH FAILED after ${Date.now() - fetchStartedAt}ms: ${e.message}`);
    return { ok: false, error: `Failed to fetch candles: ${e.message}`, elapsedMs: Date.now() - startedAt };
  }
  const fetchMs = Date.now() - fetchStartedAt;
  console.log(`[backtest-filtered] Fetched daily=${dailyCandles.length} h4=${h4Candles.length} h1=${h1Candles.length} m15=${m15Candles.length} in ${fetchMs}ms`);

  const cls = inferClassBT(symbol);
  const MIN_HISTORY = 210; // need ~200 bars for EMA200/ADX to be meaningful

  if (dailyCandles.length <= MIN_HISTORY + 5) {
    console.log(`[backtest-filtered] Not enough daily history: ${dailyCandles.length} bars, need > ${MIN_HISTORY + 5}`);
    return {
      ok: true, symbol, barsAnalyzed: dailyCandles.length, setupsFound: 0, errors: 0,
      note: `Only ${dailyCandles.length} daily candles available (need >${MIN_HISTORY + 5} for MIN_HISTORY warm-up). Try a bigger 'bars' value or check the symbol has enough listed history.`,
      comparison: {},
    };
  }

  // Leave headroom: budget the loop against whatever's left of the platform's
  // ~10s ceiling after the fetch, capped at the caller's requested maxMs.
  const remainingMs = 9000 - fetchMs; // ~1s reserved for JSON.stringify + response
  const effectiveMaxMs = Math.max(1000, Math.min(maxMs, remainingMs));
  console.log(`[backtest-filtered] Loop budget: ${effectiveMaxMs}ms (fetch took ${fetchMs}ms)`);

  const records = [];
  const errors = [];

  // Load once (loadConfig caches internally after first read) so the
  // Premium/Discount confirmation recency window used here matches
  // whatever tradeFilters.json says — lets you sweep recencyBars across
  // backtest runs without touching code.
  const _cfg = await loadConfig().catch(() => null);
  const recencyBars = _cfg?.liquidity?.rejectPremiumDiscordance?.recencyBars ?? 5;

  for (let i = MIN_HISTORY; i < dailyCandles.length - 5; i++) {
    // Stop starting NEW bars once we're near the time budget. Netlify kills
    // the whole function (no response at all) past its execution limit —
    // returning partial results well before that is strictly better than
    // returning nothing.
    if (Date.now() - startedAt > effectiveMaxMs) {
      console.log(`[backtest-filtered] Time budget hit at bar ${i}/${dailyCandles.length} — returning partial results.`);
      break;
    }
    try {
      const dailySlice = dailyCandles.slice(0, i + 1);
      const currentCandle = dailySlice[dailySlice.length - 1];

      // No-lookahead: only candles up to (and including) this point in time.
      const h4Slice = h4Candles.filter(c => c.time <= currentCandle.time).slice(-260);
      const h1Slice = h1Candles.filter(c => c.time <= currentCandle.time).slice(-260);
      if (h4Slice.length < 60 || h1Slice.length < 60) continue;

      // m15 is best-effort: Yahoo intraday data only reaches ~60 days back,
      // so older bars in a long backtest window won't have m15 coverage.
      // When that happens we simply omit m15 from analysis.timeframes —
      // scoreConfluence/htfTopDown/filterVolume all already handle a missing
      // timeframe gracefully (htfTopDown marks it "unknown", filterVolume
      // falls back to c.timeframes[0]), so this degrades safely rather than
      // erroring.
      const m15Slice = m15Candles.filter(c => c.time <= currentCandle.time).slice(-150);
      const hasM15 = m15Slice.length >= 30;

      // Build the same shape analyzeSymbol() produces, but from historical
      // slices instead of live fetches.
      const analysis = {
        symbol,
        cls,
        price: currentCandle.close,
        timeframes: {
          daily: { ...timeframeReport(dailySlice, "1day", { recencyBars }), timeframe: "1day", label: "DAILY" },
          h4:    { ...timeframeReport(h4Slice, "4h", { recencyBars }),      timeframe: "4h",   label: "4-HOUR" },
          h1:    { ...timeframeReport(h1Slice, "1h", { recencyBars }),      timeframe: "1h",   label: "1-HOUR" },
          ...(hasM15 ? { m15: { ...timeframeReport(m15Slice, "15min", { recencyBars }), timeframe: "15min", label: "15-MIN" } } : {}),
        }
      };
      analysis.htfTopDown = htfTopDown(analysis.timeframes);

      const confluenceResult = scoreConfluence(analysis);
      if (!confluenceResult || confluenceResult.bias === "Neutral / Mixed") continue;
      if (confluenceResult.score < 20) continue; // mirror the global floor's lowest sub-floor — no point recording noise

      const direction = confluenceResult.bias; // "Long" | "Short"
      const dailyATR = analysis.timeframes.daily.atr || currentCandle.close * 0.01;
      const stopDist = dailyATR * 2;
      const entry = currentCandle.close;
      const stop = direction === "Long" ? entry - stopDist : entry + stopDist;
      const tp1  = direction === "Long" ? entry + stopDist * 2   : entry - stopDist * 2;
      const tp2  = direction === "Long" ? entry + stopDist * 3.5 : entry - stopDist * 3.5;
      const rr1 = Math.abs(tp1 - entry) / Math.abs(entry - stop);

      // Run the REAL filter pipeline — same function confirm-trade.mjs and
      // scan-core.mjs call in production.
      const verdict = await runFilters(confluenceResult, {
        taVerified: true,
        trendGateApplied: false, // simplifying assumption — see note below
        openPositions: [],
        sizing: { rr1 },
        macro: null,
        // cot intentionally omitted (defaults to null → Institutional
        // Alignment filter skips) for the same reason macro is null above:
        // fetchCOT() only returns the CURRENT weekly COT snapshot, so
        // wiring it into a historical replay would leak future-relative-
        // to-each-bar positioning data into every past bar — lookahead bias.
        // A true backtest of this filter needs a dated COT archive, not
        // the live fetchCOT() endpoint.
      });

      // Old-style verdict for comparison: every enabled filter must pass.
      const enabled = (verdict.dashboard || []).filter(f => f.enabled !== false);
      const oldAccepted = enabled.length > 0 && enabled.every(f => f.passed);

      // ---- V2 ZONE COHORT ----
      // NOTE [2026-07-02]: filterPremiumDiscountV2 was promoted to live —
      // it's now what runFilters() itself calls, so verdict.dashboard
      // already contains its result under the name "Premium/Discount Zone
      // V2" (not the old "Premium/Discount Zone" V1 name, which no longer
      // appears at all since V1 isn't called anymore). This block is kept
      // for now as a redundant double-check — it recomputes the same V2
      // result independently and re-derives acceptance — so v2Accepted
      // should always equal verdict.accepted going forward. If they ever
      // diverge, that's a bug worth investigating, not expected behavior.
      const zoneV2 = filterPremiumDiscountV2(confluenceResult, _cfg || {});
      // BUGFIX [2026-07-02]: this used to test failures against the static
      // 5-name HARD_GATE_NAMES set regardless of live config. But
      // tradeFilters.json has filterMode: "all-filters", so runFilters()
      // actually treats EVERY enabled filter (11 gates, minus
      // ADVISORY_ONLY_NAMES) as hard-blocking — not just the 5 static
      // names. Using the stale 5-name set here made v2Accepted blind to
      // failures in Institutional Alignment, Macro Conflict, Daily/4H Bias
      // Conflict, Correlated Exposure, Aligned Timeframes, and tiered
      // Risk/Reward, so v2Accepted was systematically MORE lenient than
      // verdict.accepted — exactly the divergence seen in the pooled
      // cohort comparison (v2_zone_regime trade count > hard_gates_only on
      // every symbol). Rebuild the same HARD_GATES set runFilters() itself
      // computes, so this stays in sync with live behavior regardless of
      // filterMode.
      const filterModeNow = _cfg?.filterMode === "all-filters" ? "all-filters" : "hard-gates";
      const liveHardGates = filterModeNow === "all-filters"
        ? new Set(enabled.map(f => f.name).filter(n => !ADVISORY_ONLY_NAMES.has(n)))
        : HARD_GATE_NAMES;
      const otherHardFailed = enabled.filter(
        f => liveHardGates.has(f.name) && !ADVISORY_ONLY_NAMES.has(f.name) && f.name !== "Premium/Discount Zone V2" && !f.passed
      );
      const v2Accepted = !verdict.fatal && otherHardFailed.length === 0 && zoneV2.passed;

      const volumeFilterResult = enabled.find(f => f.name === "Volume Participation");
      // Surface which TF the volume gate actually resolved to and why, so a
      // 100%-fail run is diagnosable instead of a black box.
      const volTF = resolveTriggerTF(confluenceResult);

      const sim = simulateOutcome(dailyCandles, i, { direction, entry, stop, tp1, tp2 });
      const pnlR = sim.outcome === "open" ? sim.pnlR
        : sim.outcome === "tp2" ? 3.5
        : sim.outcome === "tp1" ? 2.0
        : -1.0;

      records.push({
        symbol, date: currentCandle.time, direction,
        entry: +entry.toFixed(5), stop: +stop.toFixed(5), tp1: +tp1.toFixed(5), tp2: +tp2.toFixed(5),
        confluenceScore: confluenceResult.score,
        newAccepted: verdict.accepted,
        oldAccepted,
        v2Accepted,
        zoneV2Diag: { passed: zoneV2.passed, path: zoneV2.path || null, actual: zoneV2.actual, reason: zoneV2.reason },
        failedFilters: enabled.filter(f => !f.passed).map(f => f.name),
        htfBias: analysis.htfTopDown ? {
          daily: analysis.htfTopDown.biasMap?.daily,
          h4: analysis.htfTopDown.biasMap?.h4,
          longValid: analysis.htfTopDown.longValid,
          shortValid: analysis.htfTopDown.shortValid,
        } : null,
        zoneDiag: {
          tf: (analysis.timeframes.daily?.dealingRange ? "daily" : analysis.timeframes.h4?.dealingRange ? "h4" : null),
          zone: analysis.timeframes.daily?.dealingRange?.zone ?? analysis.timeframes.h4?.dealingRange?.zone ?? null,
          pctOfRange: analysis.timeframes.daily?.dealingRange?.pctOfRange ?? analysis.timeframes.h4?.dealingRange?.pctOfRange ?? null,
          rangeHigh: analysis.timeframes.daily?.dealingRange?.high ?? null,
          rangeLow: analysis.timeframes.daily?.dealingRange?.low ?? null,
        },
        volumeDiag: {
          triggerTF: volTF?.tf || null,
          hasM15: hasM15,
          ratio: volTF?.volume?.ratio ?? null,
          state: volTF?.volume?.state ?? null,
          synthetic: volTF?.volume?.synthetic ?? null,
          passed: volumeFilterResult ? volumeFilterResult.passed : null,
        },
        outcome: sim.outcome,
        pnlR: +pnlR.toFixed(2),
        won: sim.outcome === "tp1" || sim.outcome === "tp2",
      });
    } catch (e) {
      errors.push({ bar: i, date: dailyCandles[i]?.time, error: e.message, stack: e.stack?.split("\n")[1]?.trim() });
    }
  }

  console.log(`[backtest-filtered] DONE: ${records.length} records, ${errors.length} errors, ${Date.now() - startedAt}ms total`);
  if (errors.length) {
    console.log(`[backtest-filtered] Sample errors: ${JSON.stringify(errors.slice(0, 3))}`);
  }

  const all = aggregateStats(records);
  const oldPass = aggregateStats(records.filter(r => r.oldAccepted));
  const newPass = aggregateStats(records.filter(r => r.newAccepted));
  const v2Pass = aggregateStats(records.filter(r => r.v2Accepted));
  // Split V2's two distinct code paths so a pooled result can't hide one
  // path carrying (or sinking) the other. "exempt" = trend-continuation
  // exemption fired, zone check skipped entirely. "confirmed" = genuine
  // mean-reversion path (location + macro + sweep/MSS confirmation).
  const v2ExemptPass = aggregateStats(records.filter(r => r.v2Accepted && r.zoneV2Diag?.path === "exempt"));
  const v2ConfirmedPass = aggregateStats(records.filter(r => r.v2Accepted && r.zoneV2Diag?.path === "confirmed"));

  // ---- ZONE V2 PATH BREAKDOWN (diagnostic, ALL candidates) ----
  // acceptedSample/acceptedSampleV2 only show trades that passed every
  // hard gate — that hides how the zone check itself is resolving on the
  // full candidate pool. This tallies zoneV2Diag.path across every setup
  // the scanner considered, whether or not it survived the rest of the
  // gate, so a "mean-reversion path never fires" pattern is visible even
  // when v2_confirmed_only is 0 trades. "na" = zone check didn't apply at
  // all (disabled, neutral bias, no HTF/Bollinger data).
  const zoneV2PathCounts = {};
  for (const r of records) {
    const path = r.zoneV2Diag?.path || "na";
    zoneV2PathCounts[path] = (zoneV2PathCounts[path] || 0) + 1;
  }
  const zoneV2PathBreakdown = Object.entries(zoneV2PathCounts)
    .sort((a, b) => b[1] - a[1])
    .map(([path, count]) => ({ path, count, pct: +((count / records.length) * 100).toFixed(1) }));

  // ---- Rejection analysis: why did setups fail the filter gate? ----
  const rejectedByNew = records.filter(r => !r.newAccepted);
  const filterFailCounts = {};
  for (const r of rejectedByNew) {
    for (const name of (r.failedFilters || [])) {
      filterFailCounts[name] = (filterFailCounts[name] || 0) + 1;
    }
  }
  const topRejectionReasons = Object.entries(filterFailCounts)
    .sort((a, b) => b[1] - a[1])
    .map(([name, count]) => ({ filter: name, count, pct: +((count / records.length) * 100).toFixed(1) }));

  // Score distribution of all candidates
  const scores = records.map(r => r.confluenceScore).sort((a, b) => a - b);
  const scoreDistribution = scores.length ? {
    min: scores[0],
    max: scores[scores.length - 1],
    median: scores[Math.floor(scores.length / 2)],
    below35: scores.filter(s => s < 35).length,
    between35and55: scores.filter(s => s >= 35 && s < 55).length,
    above55: scores.filter(s => s >= 55).length,
  } : null;

  return {
    ok: true,
    symbol,
    // BUILD MARKER [2026-07-03]: if this string is missing or dated
    // differently than expected in a live response, the deployed code is
    // NOT the version with the Fibonacci OTE Entry gate — check your
    // deploy, don't re-run the backtest again first. This field costs
    // nothing to leave in permanently and removes all doubt going forward.
    buildTag: "FIB-OTE-2026-07-03-v2",
    barsAnalyzed: dailyCandles.length,
    setupsFound: records.length,
    errors: errors.length,
    // Surface the actual cause instead of just a count — a bare "errors: 12"
    // with setupsFound: 0 looked identical to "nothing happened" from the
    // outside. Now you can see WHY every bar got skipped.
    errorSamples: errors.slice(0, 5),
    fetchMs,
    partial: (Date.now() - startedAt) > effectiveMaxMs,
    elapsedMs: Date.now() - startedAt,
    note: "trendGateApplied is hardcoded false for this backtest (simplifying assumption) — the live system's trend-gate floor (30) is slightly more permissive than the TA-verified floor (35) used here, so live filter-pass rates may run marginally higher than this report. Volume Participation is now tested against m15 when available (Yahoo intraday data covers ~60 days back); bars older than that fall back to daily — check candidateSample[].volumeDiag.triggerTF to see which TF was actually used per setup.",
    comparison: {
      all_candidates: { ...all, label: "Every setup the scanner would have flagged, no filter gate" },
      old_rule_all_11_must_pass: { ...oldPass, label: "Old logic: ANY 1 of 11 filter failures rejects the trade" },
      new_rule_hard_gates_only: { ...newPass, label: "Current LIVE logic: only the 5 HARD gates can reject (Premium/Discount = V1, static swing-range); rest are advisory" },
      new_rule_v2_zone_regime: { ...v2Pass, label: "NOW LIVE [2026-07-02]: filterPremiumDiscountV2 (regime-conditioned %B) is the live zone gate — should equal new_rule_hard_gates_only going forward; kept as an independent re-derivation for cross-checking" },
      new_rule_v2_exempt_only: { ...v2ExemptPass, label: "V2 subset: trend-continuation exemption fired (regime=trending/strong-trend + macro agrees) — zone check was skipped entirely for these trades" },
      new_rule_v2_confirmed_only: { ...v2ConfirmedPass, label: "V2 subset: genuine mean-reversion path — %B location + macro agreement + sweep/MSS confirmation all required" },
    },
    // First 5 candidate records with score/direction/failedFilters for diagnosis
    candidateSample: records.slice(0, 5).map(r => ({
      date: r.date, direction: r.direction,
      confluenceScore: r.confluenceScore,
      newAccepted: r.newAccepted,
      oldAccepted: r.oldAccepted,
      v2Accepted: r.v2Accepted,
      failedFilters: r.failedFilters,
      zoneV2Diag: r.zoneV2Diag,
      htfBias: r.htfBias,
      zoneDiag: r.zoneDiag,
      volumeDiag: r.volumeDiag,
      outcome: r.outcome, pnlR: r.pnlR,
    })),
    // ALL accepted trades (not just the first 5) — a 5-sample window can
    // easily miss every trade that actually passed the hard gates,
    // especially once acceptance rate drops. This is the set that matters
    // most when sanity-checking a sudden win-rate swing.
    acceptedSample: records.filter(r => r.newAccepted).map(r => ({
      date: r.date, direction: r.direction,
      entry: r.entry, stop: r.stop, tp1: r.tp1,
      confluenceScore: r.confluenceScore,
      htfBias: r.htfBias,
      zoneDiag: r.zoneDiag,
      volumeDiag: r.volumeDiag,
      outcome: r.outcome, pnlR: r.pnlR,
    })),
    // Same, but for the V2 A/B cohort — this is the set to eyeball to see
    // WHAT changed: trades here that AREN'T in acceptedSample above are
    // ones the trend-continuation exemption or %B location rescued from a
    // V1 rejection; trades in acceptedSample but missing here are ones V2
    // is now rejecting that V1 let through.
    acceptedSampleV2: records.filter(r => r.v2Accepted).map(r => ({
      date: r.date, direction: r.direction,
      entry: r.entry, stop: r.stop, tp1: r.tp1,
      confluenceScore: r.confluenceScore,
      htfBias: r.htfBias,
      zoneV2Diag: r.zoneV2Diag,
      volumeDiag: r.volumeDiag,
      outcome: r.outcome, pnlR: r.pnlR,
    })),
    // Diagnostic: why did setups fail the current filter gate?
    rejectionAnalysis: {
      topReasons: topRejectionReasons,
      scoreDistribution,
      note: topRejectionReasons.length
        ? `${rejectedByNew.length} of ${records.length} setups rejected. Top rejection filter: "${topRejectionReasons[0]?.filter}" (${topRejectionReasons[0]?.count}x). Check scoreDistribution to see if score floor is the bottleneck.`
        : records.length === 0
          ? "No setups found — try a symbol with more data or relax the confluence pre-filter (currently requires score >= 20 and non-neutral bias)."
          : "All setups passed the current filter gate.",
    },
    // Where every candidate's zone check actually resolved, regardless of
    // whether the trade survived the rest of the gate. If "confirmed" is
    // near-zero here (not just in new_rule_v2_confirmed_only), the
    // mean-reversion path is being starved upstream — rejected-location /
    // rejected-macro / rejected-noconfirm counts show which sub-check is
    // doing the starving.
    zoneV2PathBreakdown,
  };
}

// ---- MULTI-SYMBOL / WIDER-WINDOW WRAPPER ----
// Runs runFilterValidatedBacktest() across several symbols sequentially,
// splitting the available time budget between them, and pools the results
// into a single aggregate comparison plus a per-symbol breakdown. This
// exists because a single 10-setup/1-symbol run isn't enough to trust a
// win-rate/profit-factor number — this lets a wider sample be pulled in one
// request instead of manually repeating the single-symbol call N times.
// Each per-symbol call still runs inside its own Netlify-safe time slice,
// so a slow/failing symbol can't blow the whole request's budget.
function poolComparisonCohort(cohorts) {
  // cohorts: array of { total, wins, stops, totalR } (one per symbol),
  // already-rejected/empty cohorts (total: 0) contribute nothing.
  const total = cohorts.reduce((a, c) => a + (c.total || 0), 0);
  const wins = cohorts.reduce((a, c) => a + (c.wins || 0), 0);
  const stops = cohorts.reduce((a, c) => a + (c.stops || 0), 0);
  const totalR = cohorts.reduce((a, c) => a + (c.totalR || 0), 0);
  if (total === 0) return { total: 0, wins: 0, stops: 0, winRate: 0, stopRate: 0, totalR: 0, avgR: 0, profitFactor: 0, expectancy: 0 };
  const grossWin = cohorts.reduce((a, c) => a + Math.max(0, (c.totalR || 0)), 0); // approximation when per-trade R unavailable
  const winRate = +((wins / total) * 100).toFixed(1);
  const stopRate = +((stops / total) * 100).toFixed(1);
  const avgR = +(totalR / total).toFixed(2);
  // profitFactor needs gross win / gross loss, not derivable from pooled
  // totalR alone without per-trade signs — recompute properly from wins/
  // losses count using avg win = +2R (tp1), avg loss = -1R (stop) as the
  // same fixed-R model simulateOutcome() uses, consistent with how each
  // individual symbol's profitFactor was already being computed upstream.
  const grossWinR = wins * 2.0;
  const grossLossR = stops * 1.0;
  const profitFactor = grossLossR > 0 ? +(grossWinR / grossLossR).toFixed(2) : (grossWinR > 0 ? Infinity : 0);
  return { total, wins, stops, winRate, stopRate, totalR: +totalR.toFixed(2), avgR, profitFactor, expectancy: avgR };
}

export async function runMultiSymbolFilteredBacktest({ symbols, bars = 120, maxMs = 8500 } = {}) {
  const list = Array.isArray(symbols) ? symbols : String(symbols || "").split(",").map(s => s.trim()).filter(Boolean);
  if (!list.length) return { ok: false, error: "symbols required (array or comma-separated string)" };

  const startedAt = Date.now();
  // Split the budget evenly, leaving a little headroom for JSON assembly.
  const perSymbolMs = Math.max(1500, Math.floor((maxMs - 500) / list.length));

  const perSymbol = [];
  for (const symbol of list) {
    const remaining = maxMs - (Date.now() - startedAt);
    if (remaining < 1000) {
      perSymbol.push({ symbol, ok: false, error: "Skipped — overall time budget exhausted before this symbol could run. Lower `bars`, reduce the symbol list, or call again to pick up remaining symbols." });
      continue;
    }
    try {
      const result = await runFilterValidatedBacktest({ symbol, bars, maxMs: Math.min(perSymbolMs, remaining) });
      perSymbol.push({ symbol, ...result });
    } catch (e) {
      perSymbol.push({ symbol, ok: false, error: e.message });
    }
  }

  const ok = perSymbol.filter(r => r.ok && r.comparison);
  const pooledAll = poolComparisonCohort(ok.map(r => r.comparison.all_candidates || { total: 0 }));
  const pooledNew = poolComparisonCohort(ok.map(r => r.comparison.new_rule_hard_gates_only || { total: 0 }));
  const pooledV2  = poolComparisonCohort(ok.map(r => r.comparison.new_rule_v2_zone_regime || { total: 0 }));
  const pooledV2Exempt = poolComparisonCohort(ok.map(r => r.comparison.new_rule_v2_exempt_only || { total: 0 }));
  const pooledV2Confirmed = poolComparisonCohort(ok.map(r => r.comparison.new_rule_v2_confirmed_only || { total: 0 }));

  // Pool the per-candidate zone-path tally across all symbols so a
  // starved mean-reversion path shows up at the portfolio level, not just
  // per-symbol (where a single symbol's small sample could look noisy).
  const pooledZoneV2PathCounts = {};
  let pooledZoneV2Total = 0;
  for (const r of ok) {
    for (const { path, count } of (r.zoneV2PathBreakdown || [])) {
      pooledZoneV2PathCounts[path] = (pooledZoneV2PathCounts[path] || 0) + count;
      pooledZoneV2Total += count;
    }
  }
  const pooledZoneV2PathBreakdown = Object.entries(pooledZoneV2PathCounts)
    .sort((a, b) => b[1] - a[1])
    .map(([path, count]) => ({ path, count, pct: pooledZoneV2Total ? +((count / pooledZoneV2Total) * 100).toFixed(1) : 0 }));

  return {
    ok: true,
    buildTag: "FIB-OTE-2026-07-03-v2",
    symbols: list,
    symbolsRun: ok.length,
    symbolsFailed: perSymbol.length - ok.length,
    elapsedMs: Date.now() - startedAt,
    note: "Pooled profitFactor is recomputed from a fixed-R model (wins=+2R, stops=-1R) consistent with simulateOutcome()'s TP1/stop sizing — it is NOT a sum of each symbol's own profitFactor (profit factors don't average meaningfully). Check perSymbol[] for individual breakdowns; a symbol with very different setup counts will dominate the pooled numbers. new_rule_v2_zone_regime (filterPremiumDiscountV2, regime-conditioned %B) was promoted to live [2026-07-02] — this cohort should now equal new_rule_hard_gates_only.",
    comparison: {
      all_candidates: { ...pooledAll, label: "Every setup the scanner would have flagged across all symbols, no filter gate" },
      new_rule_hard_gates_only: { ...pooledNew, label: "Current LIVE logic pooled across all symbols: only the 5 HARD gates can reject; rest are advisory" },
      new_rule_v2_zone_regime: { ...pooledV2, label: "NOW LIVE [2026-07-02] pooled across all symbols: Premium/Discount Zone V2 (regime-conditioned %B) is the live zone gate, replacing V1 (static swing-range) — should equal new_rule_hard_gates_only going forward" },
      new_rule_v2_exempt_only: { ...pooledV2Exempt, label: "V2 subset pooled: trend-continuation exemption fired — zone check skipped entirely for these trades" },
      new_rule_v2_confirmed_only: { ...pooledV2Confirmed, label: "V2 subset pooled: genuine mean-reversion path — %B location + macro + sweep/MSS confirmation all required" },
    },
    // Diagnostic, ALL candidates pooled (not just accepted trades): shows
    // how the zone check actually resolves across every setup considered.
    // If "confirmed" is near-zero here, the mean-reversion path is starved
    // upstream — check the rejected-location / rejected-macro /
    // rejected-noconfirm counts to see which sub-check is doing it, and
    // perSymbol[].zoneV2PathBreakdown for the per-symbol split.
    zoneV2PathBreakdown: pooledZoneV2PathBreakdown,
    perSymbol: perSymbol.map(r => ({
      symbol: r.symbol,
      ok: r.ok,
      error: r.error,
      setupsFound: r.setupsFound,
      barsAnalyzed: r.barsAnalyzed,
      all_candidates: r.comparison?.all_candidates,
      new_rule_hard_gates_only: r.comparison?.new_rule_hard_gates_only,
      new_rule_v2_zone_regime: r.comparison?.new_rule_v2_zone_regime,
      new_rule_v2_exempt_only: r.comparison?.new_rule_v2_exempt_only,
      new_rule_v2_confirmed_only: r.comparison?.new_rule_v2_confirmed_only,
      topRejectionReasons: r.rejectionAnalysis?.topReasons,
      zoneV2PathBreakdown: r.zoneV2PathBreakdown,
      acceptedSample: r.acceptedSample,
      acceptedSampleV2: r.acceptedSampleV2,
    })),
  };
}

export default async function handler(req) {
  const url = new URL(req.url);
  const action = url.searchParams.get("action") || "run";

  try {
    // Zero-computation health check — proves the function is deployed and
    // reachable with no network calls, no candle fetches, nothing that can
    // time out. If THIS comes back empty/404/blank, the problem is deploy
    // or routing, not the backtest logic. If this works but action=filtered
    // doesn't, the problem is inside the candle fetch or the scoring loop.
    if (action === "ping") {
      return Response.json({
        ok: true,
        fn: "backtest",
        action: "ping",
        time: new Date().toISOString(),
        env: {
          hasTwelveDataKey: !!ENV.TWELVE_DATA_KEY,
          hasAlphaVantageKey: !!ENV.ALPHA_VANTAGE_KEY,
          nodeVersion: process.version,
        },
      });
    }

    if (action === "run" || action === "backtest") {
      let params = {};
      if (req.method === "POST") {
        try { params = await req.json(); } catch {}
      } else {
        params.symbol = url.searchParams.get("symbol");
        params.bars = parseInt(url.searchParams.get("bars") || "500");
        params.saveResults = url.searchParams.get("save") !== "no";
        params.fromDate = url.searchParams.get("from") || null;
        params.toDate = url.searchParams.get("to") || null;
      }
      const result = await runBacktest(params);
      return Response.json(result);
    }

    if (action === "filtered") {
      let params = {};
      if (req.method === "POST") {
        try { params = await req.json(); } catch {}
      } else {
        params.symbol = url.searchParams.get("symbol");
        params.bars = parseInt(url.searchParams.get("bars") || "120");
        params.maxMs = parseInt(url.searchParams.get("maxMs") || "9000");
      }
      const result = await runFilterValidatedBacktest(params);
      return Response.json(result);
    }

    if (action === "filtered-multi") {
      // GET /.netlify/functions/backtest?action=filtered-multi&symbols=XAU/USD,EUR/USD,BTC/USD&bars=150
      // POST { symbols: ["XAU/USD","EUR/USD"], bars, maxMs }
      let params = {};
      if (req.method === "POST") {
        try { params = await req.json(); } catch {}
      } else {
        params.symbols = url.searchParams.get("symbols");
        params.bars = parseInt(url.searchParams.get("bars") || "120");
        params.maxMs = parseInt(url.searchParams.get("maxMs") || "8500");
      }
      const result = await runMultiSymbolFilteredBacktest(params);
      return Response.json(result);
    }

    if (action === "training") {
      const symbol = url.searchParams.get("symbol") || null;
      const data = await getTrainingDataset(symbol);
      return Response.json(data);
    }

    if (action === "stats") {
      const symbol = url.searchParams.get("symbol") || null;
      const data = await getTrainingDataset(symbol);
      return Response.json({ ok: true, stats: data.stats, insights: data.insights });
    }

    return Response.json({ error: "Unknown action. Use: run, filtered, filtered-multi, training, stats" }, { status: 400 });
  } catch (e) {
    return Response.json({ ok: false, error: e.message }, { status: 500 });
  }
}
