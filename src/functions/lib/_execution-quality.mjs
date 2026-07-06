import { getStore } from "../../shims/blobs-kv-shim.mjs";

// ============================================================
// EXECUTION QUALITY ENGINE v1.0
// Models slippage, spread expansion, and liquidity impact
// before and after trade placement.
//
// This is not a broker — it wraps the execution path to:
//   1. Estimate expected slippage per asset/session/volatility
//   2. Adjust effective entry/stop/TP prices for slippage
//   3. Flag wide-spread conditions (news, open, low liquidity)
//   4. Compute adjusted R:R after execution costs
//   5. Log actual vs expected slippage per trade for learning
//
// At small retail size (0.01–0.5 lots) liquidity impact is
// negligible, so the model focuses on spread + slippage.
//
// Exported API:
//   estimateExecutionCosts(params)   → { slippage, spread, adjustedRR, warning }
//   adjustForSlippage(setup, costs)  → setup with adjusted levels
//   logActualSlippage(trade)         → persists actual for learning
//   getSlippageProfile(symbol)       → historical avg slippage
// ============================================================

// ---- Typical spread table (pips / price points) per asset ----
// Sources: broker averages during normal market hours
// spread is in PRICE UNITS (not pips) for consistency with stop math
const TYPICAL_SPREADS = {
  "XAU/USD":  { normal: 0.25, news: 1.50, lowLiq: 2.00, unit: "price" },  // Gold: ~25c normal
  "XAG/USD":  { normal: 0.015, news: 0.08, lowLiq: 0.12, unit: "price" },
  "WTI/USD":  { normal: 0.03, news: 0.15, lowLiq: 0.20, unit: "price" },
  "EURUSD":   { normal: 0.00008, news: 0.0004, lowLiq: 0.0006, unit: "price" },
  "GBP/USD":  { normal: 0.0001, news: 0.0006, lowLiq: 0.0008, unit: "price" },
  "GBP/JPY":  { normal: 0.012, news: 0.06, lowLiq: 0.09, unit: "price" },
  "USD/JPY":  { normal: 0.008, news: 0.04, lowLiq: 0.06, unit: "price" },
  "AUD/USD":  { normal: 0.00010, news: 0.0005, lowLiq: 0.0007, unit: "price" },
  "NZD/USD":  { normal: 0.00014, news: 0.0006, lowLiq: 0.0009, unit: "price" },
  "BTC/USD":  { normal: 15, news: 80, lowLiq: 150, unit: "price" },
  "ETH/USD":  { normal: 1.5, news: 8, lowLiq: 15, unit: "price" },
  "SOL/USD":  { normal: 0.05, news: 0.30, lowLiq: 0.60, unit: "price" },
  "DEFAULT":  { normal: 0.0002, news: 0.001, lowLiq: 0.002, unit: "price" },
};

// ---- Typical slippage multipliers (as fraction of spread) ----
// Market order slippage = spread × multiplier in the session/condition
const SLIPPAGE_MULTIPLIERS = {
  "London":          1.0,   // tight spreads, good fill
  "London/NY Overlap": 0.8, // best liquidity
  "NY Open":         0.9,
  "NY":              1.0,
  "Asian":           1.8,   // thin — wider effective fill
  "default":         1.2,
};

// ---- ATR-based slippage scaling ----
// In high-volatility markets, slippage increases roughly linearly with ATR multiple
function atrSlippageMultiplier(atr, normalAtr) {
  if (!atr || !normalAtr || normalAtr === 0) return 1.0;
  const ratio = atr / normalAtr;
  if (ratio > 3) return 3.0;   // extreme vol
  if (ratio > 2) return 2.0;
  if (ratio > 1.5) return 1.5;
  return 1.0;
}

// ---- Determine spread condition ----
function spreadCondition(context = {}) {
  const { isNewsWindow, isAsianSession, isMarketOpen, highVol } = context;
  if (isNewsWindow) return "news";
  if (isAsianSession || isMarketOpen === false) return "lowLiq";
  if (highVol) return "news"; // use news spread as proxy for high-vol spread
  return "normal";
}

// ====================================================================
// MAIN: ESTIMATE EXECUTION COSTS
// ====================================================================

export function estimateExecutionCosts(params = {}) {
  const {
    symbol,
    direction = "Long",
    entryPrice,
    stopPrice,
    tp1Price,
    session = "default",
    isNewsWindow = false,
    isAsianSession = false,
    atr = null,
    normalAtr = null,
    positionSizeLots = 0.1,
  } = params;

  const spreadTable = TYPICAL_SPREADS[symbol] || TYPICAL_SPREADS["DEFAULT"];
  const condition = spreadCondition({ isNewsWindow, isAsianSession });
  const rawSpread = spreadTable[condition];

  // Session slippage multiplier
  const sessionMult = SLIPPAGE_MULTIPLIERS[session] || SLIPPAGE_MULTIPLIERS["default"];

  // ATR-based multiplier
  const atrMult = atrSlippageMultiplier(atr, normalAtr);

  // Effective slippage = spread × session × atr multipliers
  const slippagePerSide = rawSpread * sessionMult * atrMult;

  // For large sizes, add a small market-impact premium (negligible at retail)
  // Impact = 0 for < 1 lot; linear beyond that
  const impactPremium = positionSizeLots > 1 ? (positionSizeLots - 1) * rawSpread * 0.05 : 0;

  const totalSlippage = slippagePerSide + impactPremium;

  // Adjusted prices (slippage works against you at entry)
  const isLong = direction === "Long";
  const adjustedEntry = isLong
    ? entryPrice + totalSlippage    // you buy higher
    : entryPrice - totalSlippage;  // you sell lower

  // Stop is not affected by entry slippage but by stop fill slippage (same magnitude)
  const adjustedStop = isLong
    ? stopPrice - totalSlippage    // stop fills lower (worse)
    : stopPrice + totalSlippage;  // stop fills higher (worse)

  const adjustedTp1 = isLong
    ? tp1Price - totalSlippage * 0.5   // TP fills slightly lower (limit, less slippage)
    : tp1Price + totalSlippage * 0.5;

  // Adjusted R:R
  const rawRisk = Math.abs(entryPrice - stopPrice);
  const rawReward = Math.abs(tp1Price - entryPrice);
  const adjRisk = Math.abs(adjustedEntry - adjustedStop);
  const adjReward = Math.abs(adjustedTp1 - adjustedEntry);

  const rawRR = rawRisk > 0 ? +(rawReward / rawRisk).toFixed(2) : 0;
  const adjRR = adjRisk > 0 ? +(adjReward / adjRisk).toFixed(2) : 0;

  // Cost as % of raw risk
  const costPctOfRisk = rawRisk > 0 ? +((totalSlippage * 2 / rawRisk) * 100).toFixed(1) : 0;

  // Warning flags
  const warnings = [];
  if (condition === "news") warnings.push("⚠️ News window — spread may be 4-6× normal");
  if (condition === "lowLiq") warnings.push("⚠️ Low liquidity session — expect wider fills");
  if (atrMult > 1.5) warnings.push(`⚠️ High volatility (ATR ${(atrMult).toFixed(1)}× normal) — slippage elevated`);
  if (adjRR < 1.5 && rawRR >= 1.5) warnings.push(`⚠️ Execution costs reduce R:R from ${rawRR} to ${adjRR} — below 1.5:1`);
  if (costPctOfRisk > 15) warnings.push(`⚠️ Execution cost is ${costPctOfRisk}% of risk — consider limit entry`);

  return {
    symbol,
    spreadCondition: condition,
    rawSpread,
    slippagePerSide: +totalSlippage.toFixed(symbol === "BTC/USD" ? 2 : 5),
    adjustedEntry:   +adjustedEntry.toFixed(symbol.includes("JPY") ? 3 : 5),
    adjustedStop:    +adjustedStop.toFixed(symbol.includes("JPY") ? 3 : 5),
    adjustedTp1:     +adjustedTp1.toFixed(symbol.includes("JPY") ? 3 : 5),
    rawRR,
    adjRR,
    costPctOfRisk,
    warnings,
    recommendation: adjRR >= 1.5
      ? (warnings.length === 0 ? "✅ Clean entry — proceed" : "⚡ Proceed with noted cautions")
      : "❌ Execution costs erode R:R below minimum — wait for better entry",
  };
}

// ====================================================================
// ADJUST SETUP for slippage (modifies entry/stop/TP in the setup object)
// ====================================================================

export function adjustSetupForSlippage(setup, session = "default", context = {}) {
  if (!setup || !setup.entry || !setup.stop) return setup;

  const costs = estimateExecutionCosts({
    symbol: setup.symbol,
    direction: setup.direction,
    entryPrice: setup.entry,
    stopPrice: setup.stop,
    tp1Price: setup.tp1,
    session,
    ...context,
  });

  return {
    ...setup,
    // Keep originals for reference
    rawEntry: setup.entry,
    rawStop: setup.stop,
    rawTp1: setup.tp1,
    // Adjusted levels
    effectiveEntry: costs.adjustedEntry,
    effectiveStop:  costs.adjustedStop,
    effectiveTp1:   costs.adjustedTp1,
    effectiveRR:    costs.adjRR,
    executionCosts: costs,
  };
}

// ====================================================================
// LOG ACTUAL SLIPPAGE (call after trade fills to build history)
// ====================================================================

export async function logActualSlippage(trade) {
  // trade: { symbol, direction, expectedEntry, actualEntry, session, timestamp }
  if (!trade?.symbol || !trade?.expectedEntry || !trade?.actualEntry) return;

  const actualSlip = Math.abs(trade.actualEntry - trade.expectedEntry);

  try {
    const store = getStore("kih-trades");
    const existing = await store.get("slippage-log", { type: "json" }) || [];
    existing.push({
      symbol: trade.symbol,
      direction: trade.direction,
      expectedEntry: trade.expectedEntry,
      actualEntry: trade.actualEntry,
      actualSlippage: +actualSlip.toFixed(5),
      session: trade.session,
      timestamp: trade.timestamp || new Date().toISOString(),
    });
    // Keep last 500 records
    const trimmed = existing.slice(-500);
    await store.set("slippage-log", JSON.stringify(trimmed));
  } catch {}
}

// ====================================================================
// GET SLIPPAGE PROFILE for a symbol (from logged history)
// ====================================================================

export async function getSlippageProfile(symbol) {
  try {
    const store = getStore("kih-trades");
    const log = await store.get("slippage-log", { type: "json" }) || [];
    const forSymbol = log.filter(l => l.symbol === symbol);

    if (forSymbol.length < 3) {
      return { symbol, historicalData: false, usedEstimate: true };
    }

    const slippages = forSymbol.map(l => l.actualSlippage);
    const avg = slippages.reduce((s, v) => s + v, 0) / slippages.length;
    const max = Math.max(...slippages);
    const sessions = {};
    for (const l of forSymbol) {
      if (!sessions[l.session]) sessions[l.session] = [];
      sessions[l.session].push(l.actualSlippage);
    }
    const bySession = {};
    for (const [sess, vals] of Object.entries(sessions)) {
      bySession[sess] = +(vals.reduce((s,v)=>s+v,0)/vals.length).toFixed(5);
    }

    return {
      symbol,
      sampleSize: forSymbol.length,
      avgSlippage: +avg.toFixed(5),
      maxSlippage: +max.toFixed(5),
      bySession,
      historicalData: true,
    };
  } catch {
    return { symbol, historicalData: false, error: true };
  }
}

// ====================================================================
// SPREAD-AWARE ENTRY SUGGESTION
// For limit orders: suggest an entry level that accounts for
// expected spread so the actual fill is at the intended price
// ====================================================================

export function suggestLimitEntry(symbol, intendedEntry, direction, session = "London/NY Overlap") {
  const spreadTable = TYPICAL_SPREADS[symbol] || TYPICAL_SPREADS["DEFAULT"];
  const spread = spreadTable.normal;
  const isLong = direction === "Long";

  // For a long limit order: place the limit BELOW intended entry by half the spread
  // so that when the ask fills you, you get approximately the intended mid-price
  const suggestedLimit = isLong
    ? +(intendedEntry - spread * 0.5).toFixed(5)
    : +(intendedEntry + spread * 0.5).toFixed(5);

  return {
    intendedEntry,
    suggestedLimit,
    spreadAllowance: spread * 0.5,
    note: `Limit placed ${(spread * 0.5).toFixed(5)} ${isLong ? "below" : "above"} intended entry to offset spread`,
  };
}
