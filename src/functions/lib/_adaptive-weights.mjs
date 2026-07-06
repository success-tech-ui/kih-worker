import { getStore } from "../../shims/blobs-kv-shim.mjs";

// ============================================================
// ADAPTIVE WEIGHT OPTIMIZATION ENGINE v1.0
// Bayesian-style weight updating based on historical trade outcomes.
//
// Replaces the static rules-based weight table with a system that:
//   1. Reads closed trade journal from Netlify Blobs
//   2. Computes performance per setup-type / regime / session
//   3. Updates confluence weights using a simplified Bayesian update rule
//   4. Falls back to base weights when sample size is too small (< 20 trades)
//
// This is NOT black-box ML — every weight change is explainable.
// The update formula is:
//   new_weight = prior_weight × (1 + learning_rate × (observed_wr - expected_wr))
// where expected_wr is the "fair" win rate for that weight (50% baseline).
//
// Exported API:
//   getAdaptiveWeights(context)          → weights object for this session
//   updateWeightsFromJournal()           → recomputes & stores weights
//   explainWeights(weights, context)     → human-readable reasoning
// ============================================================

// Base weights (institutional priors — what the system starts with)
const BASE_WEIGHTS = {
  // Order-flow structure signals
  htfAlignment:        0.25,  // Daily/4H agreement — highest weight
  orderBlock:          0.18,  // Price in institutional OB
  fairValueGap:        0.14,  // FVG pullback
  liquiditySweep:      0.16,  // Confirmed stop hunt reversal
  // Technical
  adxTrend:            0.12,  // ADX trending confirmation
  emaStack:            0.08,  // EMA20/50 stack
  rsiContext:          0.04,  // RSI overbought/oversold
  volume:              0.03,  // Volume participation
};

// Learning rate — how fast weights shift per new batch (conservative)
const LEARNING_RATE = 0.05;

// Minimum trades before shifting weights
const MIN_SAMPLE = 20;

// Maximum weight shift per update cycle (±30% of base)
const MAX_SHIFT = 0.30;

const STORE_KEY = "adaptive-weights";

async function blobStore() {
  return getStore("kih-trades");
}

async function getJournal() {
  try {
    const store = await blobStore();
    const raw = await store.get("trade-journal", { type: "json" });
    return Array.isArray(raw) ? raw : [];
  } catch { return []; }
}

// ---- Compute win-rate for trades where a given signal was present ----
function winRateForSignal(trades, signalKey) {
  const withSignal = trades.filter(t => {
    const signals = t.signals || t.reasons || [];
    const sigStr = Array.isArray(signals) ? signals.join(" ") : String(signals);
    return sigStr.toLowerCase().includes(signalKey.toLowerCase());
  });
  if (withSignal.length < 5) return null; // not enough data
  const wins = withSignal.filter(t => (t.pnl ?? t.r ?? 0) > 0).length;
  return { winRate: wins / withSignal.length, n: withSignal.length };
}

// ---- Bayesian-style weight update ----
function updateWeight(priorWeight, observedWinRate, expectedWinRate = 0.5) {
  const delta = observedWinRate - expectedWinRate;
  const newWeight = priorWeight * (1 + LEARNING_RATE * delta);
  // Clamp to ±MAX_SHIFT of base
  const min = priorWeight * (1 - MAX_SHIFT);
  const max = priorWeight * (1 + MAX_SHIFT);
  return Math.max(min, Math.min(max, newWeight));
}

// ---- Renormalize weights to sum to 1 ----
function normalize(weights) {
  const total = Object.values(weights).reduce((s, v) => s + v, 0);
  if (total === 0) return { ...BASE_WEIGHTS };
  const out = {};
  for (const [k, v] of Object.entries(weights)) {
    out[k] = +(v / total).toFixed(4);
  }
  return out;
}

// ---- Context multipliers (regime + session adjustments) ----
function applyContext(weights, context = {}) {
  const adjusted = { ...weights };
  const { regime, session } = context;

  // In trending regime: boost ADX and EMA, reduce OB/FVG slightly
  if (regime === "trending_strong") {
    adjusted.adxTrend    *= 1.2;
    adjusted.emaStack    *= 1.15;
    adjusted.orderBlock  *= 0.90;
    adjusted.fairValueGap *= 0.90;
  }

  // In ranging regime: boost OB and FVG (mean reversion signals), reduce ADX
  if (regime === "ranging") {
    adjusted.orderBlock   *= 1.2;
    adjusted.fairValueGap *= 1.2;
    adjusted.adxTrend     *= 0.75;
  }

  // In high volatility: boost HTF alignment and liquidity sweeps (structure confirmation)
  if (regime === "high_volatility") {
    adjusted.htfAlignment    *= 1.25;
    adjusted.liquiditySweep  *= 1.15;
    adjusted.volume          *= 1.20;
  }

  // Risk-off: heavily weight HTF and liquidity sweeps; reduce aggressive entries
  if (regime === "risk_off") {
    adjusted.htfAlignment    *= 1.30;
    adjusted.liquiditySweep  *= 1.20;
    adjusted.orderBlock      *= 0.85;
  }

  // London/NY overlap: slightly favor technical confirmation
  if (session === "London/NY Overlap" || session === "NY Open") {
    adjusted.volume    *= 1.15;
    adjusted.adxTrend  *= 1.10;
  }

  return normalize(adjusted);
}

// ====================================================================
// MAIN: UPDATE WEIGHTS FROM JOURNAL
// ====================================================================

export async function updateWeightsFromJournal() {
  const journal = await getJournal();
  const closed = journal.filter(t => t.status === "closed" || t.exitType != null);

  if (closed.length < MIN_SAMPLE) {
    return {
      weights: normalize({ ...BASE_WEIGHTS }),
      source: "prior",
      reason: `Insufficient closed trades (${closed.length}/${MIN_SAMPLE} needed)`,
      sampleSize: closed.length,
    };
  }

  // Map signal names to searchable keywords in trade reasons
  const signalKeywords = {
    htfAlignment:    ["htf", "top-down", "daily.*4h", "alignment"],
    orderBlock:      ["order block", "ob zone", "ob pull"],
    fairValueGap:    ["fair value", "fvg", "imbalance"],
    liquiditySweep:  ["liquidity sweep", "stop hunt", "sweep"],
    adxTrend:        ["adx", "trending", "adx >"],
    emaStack:        ["ema", "ema20", "ema stack"],
    rsiContext:      ["rsi", "overbought", "oversold"],
    volume:          ["volume", "vol"],
  };

  const updatedWeights = { ...BASE_WEIGHTS };
  const updateLog = {};

  for (const [signal, keywords] of Object.entries(signalKeywords)) {
    // Check all keyword variants
    let bestResult = null;
    for (const kw of keywords) {
      const result = winRateForSignal(closed, kw);
      if (result && (!bestResult || result.n > bestResult.n)) {
        bestResult = result;
      }
    }

    if (bestResult) {
      const prior = BASE_WEIGHTS[signal];
      const updated = updateWeight(prior, bestResult.winRate);
      updatedWeights[signal] = updated;
      updateLog[signal] = {
        prior: +prior.toFixed(4),
        observed_wr: +(bestResult.winRate * 100).toFixed(1),
        sample_n: bestResult.n,
        updated: +updated.toFixed(4),
        direction: updated > prior ? "increased" : "decreased",
      };
    }
  }

  const normalized = normalize(updatedWeights);

  const result = {
    weights: normalized,
    updateLog,
    source: "adaptive",
    sampleSize: closed.length,
    asOf: new Date().toISOString(),
  };

  // Persist
  try {
    const store = await blobStore();
    await store.set(STORE_KEY, JSON.stringify(result));
  } catch {}

  return result;
}

// ====================================================================
// GET WEIGHTS (with context adjustment)
// ====================================================================

export async function getAdaptiveWeights(context = {}) {
  // Try to load stored adaptive weights
  try {
    const store = await blobStore();
    const raw = await store.get(STORE_KEY, { type: "text" });
    if (raw) {
      const stored = JSON.parse(raw);
      const ageMs = Date.now() - new Date(stored.asOf || 0).getTime();
      // Use stored weights if < 24h old
      if (ageMs < 24 * 60 * 60 * 1000 && stored.weights) {
        return {
          ...stored,
          weights: applyContext(stored.weights, context),
          contextApplied: context,
        };
      }
    }
  } catch {}

  // Fallback: recompute from journal
  const fresh = await updateWeightsFromJournal();
  return {
    ...fresh,
    weights: applyContext(fresh.weights, context),
    contextApplied: context,
  };
}

// ====================================================================
// EXPLAIN WEIGHTS (human-readable for committee prompt)
// ====================================================================

export function explainWeights(weights, updateLog = {}) {
  const lines = ["Weight allocation (adaptive — updated from trade history):"];
  const sorted = Object.entries(weights).sort((a, b) => b[1] - a[1]);

  for (const [signal, w] of sorted) {
    const log = updateLog[signal];
    const pct = (w * 100).toFixed(1);
    if (log) {
      const arrow = log.direction === "increased" ? "↑" : "↓";
      lines.push(`  ${signal}: ${pct}% (${arrow} from ${(log.prior*100).toFixed(1)}% — observed WR ${log.observed_wr}% on ${log.sample_n} trades)`);
    } else {
      lines.push(`  ${signal}: ${pct}% (prior — insufficient sample)`);
    }
  }
  return lines.join("\n");
}

// ====================================================================
// SCORE A SETUP using adaptive weights
// ====================================================================

export function scoreSetupAdaptive(signals, weights) {
  // signals: { htfAlignment: bool, orderBlock: bool, fairValueGap: bool, ... }
  let score = 0;
  for (const [key, weight] of Object.entries(weights)) {
    if (signals[key]) score += weight;
  }
  // Return 0–100
  return +(score * 100).toFixed(1);
}
