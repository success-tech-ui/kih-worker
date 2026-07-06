// ============================================================
// ROLLING CORRELATION ENGINE v1.0
// Replaces static hardcoded correlation matrix with dynamic
// rolling calculations over 30/60/90/180-day windows.
//
// Pulls candle closes from _ta.mjs fetchCandles (free Twelve Data)
// and computes Pearson correlation for every pair in the watchlist.
// Results are stored in Netlify Blobs so they persist between scans.
//
// Exported API:
//   getRollingCorrelations(symbols, windows?)   → { pairs, matrix, asOf }
//   getCorrelation(sym1, sym2, window?)          → number (-1..1) | null
//   refreshCorrelations(symbols)                 → stores & returns matrix
// ============================================================

import { fetchCandles } from "./_ta.mjs";

import { getStore } from "../../shims/blobs-kv-shim.mjs";
const STORE_KEY = "rolling-correlations";
const DEFAULT_WINDOWS = [30, 60, 90, 180]; // trading days
const REFRESH_HOURS = 6; // recalculate at most every 6 hours

async function blobStore() {
  return getStore("kih-trades");
}

// ---- Pearson correlation between two equal-length arrays ----
function pearson(a, b) {
  const n = a.length;
  if (n < 10) return null; // too few points
  const meanA = a.reduce((s, v) => s + v, 0) / n;
  const meanB = b.reduce((s, v) => s + v, 0) / n;
  let num = 0, dA = 0, dB = 0;
  for (let i = 0; i < n; i++) {
    const da = a[i] - meanA;
    const db = b[i] - meanB;
    num += da * db;
    dA  += da * da;
    dB  += db * db;
  }
  if (dA === 0 || dB === 0) return null;
  return +(num / Math.sqrt(dA * dB)).toFixed(4);
}

// ---- Percent-change series from closes ----
function returns(closes) {
  const r = [];
  for (let i = 1; i < closes.length; i++) {
    r.push((closes[i] - closes[i - 1]) / closes[i - 1]);
  }
  return r;
}

// ---- Align two return series to their overlapping window ----
function alignedSlice(retA, retB, days) {
  const len = Math.min(retA.length, retB.length, days);
  return [retA.slice(-len), retB.slice(-len)];
}

// ---- Fetch closes for one symbol (180 bars is enough for all windows) ----
async function fetchCloses(symbol) {
  try {
    const candles = await fetchCandles(symbol, "1day", 200);
    if (!candles || candles.length < 15) return null;
    return candles.map(c => c.close);
  } catch {
    return null;
  }
}

// ---- Build the full rolling correlation matrix ----
export async function refreshCorrelations(symbols, windows = DEFAULT_WINDOWS) {
  // Fetch all closes in parallel (rate-limit aware: Twelve Data free = 8 req/min)
  // Batch with a small delay so we don't hit rate limits
  const closesMap = {};
  for (const sym of symbols) {
    closesMap[sym] = await fetchCloses(sym);
    // Small pause between fetches to respect free-tier rate limits
    await new Promise(r => setTimeout(r, 800));
  }

  // Build return series
  const returnsMap = {};
  for (const [sym, closes] of Object.entries(closesMap)) {
    if (closes) returnsMap[sym] = returns(closes);
  }

  // Compute pairwise correlations for each window
  const pairs = {};
  const matrix = {}; // matrix[sym1][sym2][window] = corr

  const syms = Object.keys(returnsMap);
  for (let i = 0; i < syms.length; i++) {
    const s1 = syms[i];
    if (!matrix[s1]) matrix[s1] = {};
    for (let j = i + 1; j < syms.length; j++) {
      const s2 = syms[j];
      const pairKey = `${s1}|${s2}`;
      pairs[pairKey] = {};
      if (!matrix[s2]) matrix[s2] = {};
      if (!matrix[s1][s2]) matrix[s1][s2] = {};
      if (!matrix[s2][s1]) matrix[s2][s1] = {};

      for (const w of windows) {
        const [rA, rB] = alignedSlice(returnsMap[s1], returnsMap[s2], w);
        const corr = pearson(rA, rB);
        pairs[pairKey][w] = corr;
        matrix[s1][s2][w] = corr;
        matrix[s2][s1][w] = corr;
      }
    }
  }

  const result = {
    pairs,
    matrix,
    symbols: syms,
    windows,
    asOf: new Date().toISOString(),
    coveredSymbols: Object.keys(closesMap).filter(s => closesMap[s] !== null),
    failedSymbols: Object.keys(closesMap).filter(s => closesMap[s] === null),
  };

  // Persist to Blobs
  try {
    const store = await blobStore();
    await store.set(STORE_KEY, JSON.stringify(result));
  } catch { /* non-fatal — will recompute next time */ }

  return result;
}

// ---- Load from Blobs or recompute if stale ----
export async function getRollingCorrelations(symbols, windows = DEFAULT_WINDOWS) {
  try {
    const store = await blobStore();
    const raw = await store.get(STORE_KEY, { type: "text" });
    if (raw) {
      const cached = JSON.parse(raw);
      const ageMs = Date.now() - new Date(cached.asOf).getTime();
      if (ageMs < REFRESH_HOURS * 60 * 60 * 1000) {
        return cached;
      }
    }
  } catch { /* cache miss — recompute */ }

  return await refreshCorrelations(symbols, windows);
}

// ---- Single-pair lookup (falls back to static table if not computed) ----
const STATIC_FALLBACK = {
  "XAU/USD|XAG/USD": 0.78, "XAU/USD|EURUSD": -0.42,
  "XAU/USD|GBP/USD": -0.38, "XAU/USD|USDJPY": -0.35,
  "EURUSD|GBP/USD": 0.82, "EURUSD|USDJPY": -0.65,
  "GBP/USD|USDJPY": -0.70, "NZD/USD|AUD/USD": 0.85,
  "BTC/USD|ETH/USD": 0.72,
};

export async function getCorrelation(sym1, sym2, window = 60) {
  try {
    const store = await blobStore();
    const raw = await store.get(STORE_KEY, { type: "text" });
    if (raw) {
      const data = JSON.parse(raw);
      const corr = data.matrix?.[sym1]?.[sym2]?.[window]
                ?? data.matrix?.[sym2]?.[sym1]?.[window];
      if (corr !== null && corr !== undefined) return corr;
    }
  } catch {}

  // Static fallback
  const key = `${sym1}|${sym2}`;
  const rkey = `${sym2}|${sym1}`;
  return STATIC_FALLBACK[key] ?? STATIC_FALLBACK[rkey] ?? 0;
}

// ---- Correlation summary for a new trade vs open positions ----
// Returns the highest absolute correlation found (worst-case exposure)
export async function getMaxCorrelation(newSymbol, openSymbols, window = 60) {
  let maxCorr = 0;
  let maxPair = null;
  for (const sym of openSymbols) {
    const c = await getCorrelation(newSymbol, sym, window);
    if (Math.abs(c) > Math.abs(maxCorr)) {
      maxCorr = c;
      maxPair = sym;
    }
  }
  return { maxCorr, maxPair };
}

// ---- Multi-window summary (for committee / weekly report) ----
export async function correlationSummary(sym1, sym2) {
  const windows = DEFAULT_WINDOWS;
  const result = {};
  for (const w of windows) {
    result[`${w}d`] = await getCorrelation(sym1, sym2, w);
  }
  // Trend: is correlation increasing or decreasing?
  const vals = windows.map(w => result[`${w}d`]).filter(v => v !== null);
  if (vals.length >= 2) {
    result.trend = vals[0] > vals[vals.length - 1] ? "increasing" : "decreasing";
    result.stable = Math.abs(vals[0] - vals[vals.length - 1]) < 0.1;
  }
  return result;
}
