// ============================================================
// DYNAMIC POSITION SIZING ENGINE v1.1
// Institutional-grade position sizing based on confluence & regime.
// Increases size on high-conviction setups, decreases on marginal ones.
//
// FIXES vs v1.0:
//   - Confluence tier selection was always resolving to "Weak Setup"
//     regardless of actual score, because the Object.entries loop iterated
//     ELITE→STRONG→STANDARD→MARGINAL→WEAK in insertion order and WEAK
//     (confluenceMin:0) matched every score ≥ 0, overwriting the correct
//     result on every iteration. Fixed: pick the LAST tier whose min ≤ score
//     by sorting DESCENDING — i.e. the highest tier this score qualifies for.
//   - perPointFor() added: dollarRisk/stopDistance is NOT a broker-correct
//     lot count without multiplying by the instrument's per-point contract
//     value first. Previously returned 100x–100,000x oversized lots on
//     gold/forex. Now returns correct lot counts that match _tradelocker.mjs.
//   - Quantization now uses the broker's lotStep (not instrumentTickSize)
//     so lot rounding uses the right granularity.
// ============================================================

// Base risk per trade (can be overridden per account)
const BASE_RISK_PER_TRADE = 0.01; // 1% account risk baseline

// Position sizing multipliers
const SIZING_TIERS = {
  ELITE:    { confluenceMin: 85, riskMultiplier: 1.5, label: "Elite Setup",    color: "green"  },
  STRONG:   { confluenceMin: 70, riskMultiplier: 1.2, label: "Strong Setup",   color: "blue"   },
  STANDARD: { confluenceMin: 55, riskMultiplier: 1.0, label: "Standard Setup", color: "gray"   },
  MARGINAL: { confluenceMin: 40, riskMultiplier: 0.6, label: "Marginal Setup", color: "yellow" },
  WEAK:     { confluenceMin:  0, riskMultiplier: 0.3, label: "Weak Setup",     color: "red"    },
};

// Regime-based multipliers
const REGIME_MULTIPLIERS = {
  trending_strong: { baseMultiplier: 1.2, label: "Trending — Can size up" },
  ranging:         { baseMultiplier: 0.9, label: "Ranging — Size down slightly" },
  high_volatility: { baseMultiplier: 0.7, label: "High Vol — Reduce size 30%" },
  risk_on:         { baseMultiplier: 1.1, label: "Risk-On — Slight increase" },
  risk_off:        { baseMultiplier: 0.6, label: "Risk-Off — Reduce size 40%" },
  unknown:         { baseMultiplier: 1.0, label: "Unknown regime — Standard size" },
};

// Account-level constraints
const ACCOUNT_CONSTRAINTS = {
  MAX_RISK_PER_TRADE:  0.02,  // Never risk more than 2%
  MAX_DAILY_RISK:      0.06,  // Never risk more than 6% in a day
  MAX_WEEKLY_RISK:     0.15,  // Never risk more than 15% in a week
  MIN_POSITION_SIZE:   0.01,  // Minimum 0.01 lots/contracts
  MAX_POSITION_SIZE:  10.0,   // Maximum 10 lots/contracts
};

// Per-point/contract value, mirroring _routing.mjs perPoint() and
// _tradelocker.mjs perPointFor(). Kept as a local copy (not imported) to
// avoid a circular import, same convention used in _tradelocker.mjs.
// This is the dollar value of a 1.0-price-unit move on 1 lot/unit — without
// it, dollarRisk/stopDistance is NOT a lot size, it's a raw unit count that
// is wrong by the contract multiplier for every instrument except 1:1 ones
// (e.g. 100x too large for gold, where 1 lot = 100oz).
function perPointFor(cls, symbol) {
  const c = String(cls || "").toLowerCase();
  if (symbol === "XAU/USD") return 100;
  if (symbol === "XAG/USD") return 5000;
  if (symbol === "WTI/USD" || symbol === "USOIL") return 1000;
  if (c === "forex" && /JPY/.test(symbol)) return 1000;
  if (c === "forex") return 100000;
  if (c === "crypto") return 1;
  if (c === "stocks" || c === "stocks-usa" || c === "stocks-eu") return 1;
  if (c === "indices") return 100;
  if (c === "etfs") return 1;
  return 1;
}

// ====================================================================
// CALCULATE POSITION SIZE
// ====================================================================

export function calculatePositionSize(params) {
  const {
    accountEquity,
    entryPrice,
    stopLossPrice,
    confluenceScore = 55,
    regime = null,
    symbol = null,
    cls = null,
    lotStep = null,
    minLot = null,
    openRiskToday = 0,
    openRiskWeek = 0,
  } = params;

  // Calculate stop distance in price units, then convert to a per-lot
  // dollar-risk rate using the instrument's contract value (perPoint).
  // riskPerLot is "$ at risk for 1.0 lot/unit at this stop distance" —
  // dollarRisk / riskPerLot is what actually yields a broker-correct lot
  // count. Previously this divided by raw stopDistance only, which is only
  // correct for 1:1 instruments and is wrong by 100x-100,000x otherwise.
  const stopDistance = Math.abs(entryPrice - stopLossPrice);
  const pp = perPointFor(cls, symbol);
  const riskPerLot = stopDistance * pp;

  // FIX: select the highest tier whose confluenceMin ≤ score by checking
  // tiers in descending confluenceMin order. The old ascending loop always
  // ended on WEAK (confluenceMin:0) because WEAK matched everything.
  const sortedTiers = Object.values(SIZING_TIERS)
    .sort((a, b) => b.confluenceMin - a.confluenceMin);
  let confluenceTier = SIZING_TIERS.WEAK;
  for (const tier of sortedTiers) {
    if (confluenceScore >= tier.confluenceMin) {
      confluenceTier = tier;
      break;
    }
  }

  // Regime multiplier
  const regimeMultiplier = (REGIME_MULTIPLIERS[regime] || REGIME_MULTIPLIERS.unknown)
    .baseMultiplier;

  // Calculate base position size
  let riskPerTrade = BASE_RISK_PER_TRADE * confluenceTier.riskMultiplier * regimeMultiplier;

  // Apply account constraints
  riskPerTrade = Math.min(riskPerTrade, ACCOUNT_CONSTRAINTS.MAX_RISK_PER_TRADE);

  // Check daily/weekly limits
  if (openRiskToday + riskPerTrade > ACCOUNT_CONSTRAINTS.MAX_DAILY_RISK) {
    riskPerTrade = Math.max(0, ACCOUNT_CONSTRAINTS.MAX_DAILY_RISK - openRiskToday);
  }
  if (openRiskWeek + riskPerTrade > ACCOUNT_CONSTRAINTS.MAX_WEEKLY_RISK) {
    riskPerTrade = Math.max(0, ACCOUNT_CONSTRAINTS.MAX_WEEKLY_RISK - openRiskWeek);
  }

  // Convert risk to a broker-correct lot count via riskPerLot (not raw
  // stopDistance — see perPointFor comment above).
  const dollarRisk = accountEquity * riskPerTrade;
  const positionSize = riskPerLot > 0 ? dollarRisk / riskPerLot : 0;

  // Quantize to the broker's LOT STEP (e.g. 0.01), not a price tick — those
  // are different units and conflating them under the old `instrumentTickSize`
  // param rounded lot size to price-tick granularity, not lot-step granularity.
  // Round DOWN so quantizing never pushes risk above target.
  const step = lotStep && lotStep > 0 ? lotStep : 0.01;
  const quantizedSize = Math.floor(positionSize / step) * step;

  // Apply min/max constraints. If a real broker minLot is known and the
  // quantized size falls below it, snap up to minLot (matches the
  // executeTrade()/_tradelocker.mjs small-account behavior) rather than the
  // old fixed 0.01 floor, which can silently multiply risk on instruments
  // whose real minLot is larger than 0.01.
  const floor = minLot && minLot > 0 ? minLot : ACCOUNT_CONSTRAINTS.MIN_POSITION_SIZE;
  const finalSize = Math.max(
    floor,
    Math.min(quantizedSize, ACCOUNT_CONSTRAINTS.MAX_POSITION_SIZE)
  );

  return {
    positionSize: finalSize,
    calculatedRisk: dollarRisk.toFixed(2),
    percentRisk: (riskPerTrade * 100).toFixed(2) + "%",
    confluenceTier: {
      tier: confluenceTier.label,
      score: confluenceScore,
      riskMultiplier: confluenceTier.riskMultiplier,
    },
    regimeAdjustment: {
      regime,
      multiplier: regimeMultiplier,
      description: (REGIME_MULTIPLIERS[regime] || REGIME_MULTIPLIERS.unknown).label,
    },
    accountStatus: {
      dailyRiskUsed:  ((openRiskToday + riskPerTrade) * 100).toFixed(2) + "%",
      weeklyRiskUsed: ((openRiskWeek  + riskPerTrade) * 100).toFixed(2) + "%",
      hasCapacity: openRiskToday + riskPerTrade <= ACCOUNT_CONSTRAINTS.MAX_DAILY_RISK,
    },
    sizing: {
      baseSize:      accountEquity,
      accountEquity: accountEquity,
      riskAmount:    dollarRisk,
      stopDistance,
      // Display-only estimate: dollar value of a 1R move (same distance as
      // the stop) at finalSize. Not the actual take-profit reward — caller
      // doesn't pass a TP price into this function.
      oneRDollarEstimate: +(finalSize * riskPerLot).toFixed(2),
    },
  };
}

// ====================================================================
// KELLY CRITERION (Advanced)
// ====================================================================

// Kelly formula: f = (bp - q) / b
// where: f = fraction of bankroll, b = odds, p = win probability, q = loss probability
export function kellyPositionSize(params) {
  const {
    accountEquity,
    winRate, // 0-1
    avgWin,
    avgLoss,
    entrySL,
    entryTP,
    confluenceScore = 55,
  } = params;

  if (winRate <= 0 || winRate >= 1) {
    return null; // Invalid win rate
  }

  const lossRate = 1 - winRate;
  const riskRewardRatio = avgWin / Math.abs(avgLoss);
  const b = riskRewardRatio;
  const p = winRate;
  const q = lossRate;

  // Kelly formula
  let kellyFraction = (b * p - q) / b;

  // Apply safety factor (half Kelly is more conservative)
  kellyFraction = kellyFraction * 0.5; // Half Kelly for robustness

  // Scale by confluence
  const confluenceFactor = confluenceScore / 100;
  kellyFraction = kellyFraction * confluenceFactor;

  // Cap at maximum
  kellyFraction = Math.min(kellyFraction, ACCOUNT_CONSTRAINTS.MAX_RISK_PER_TRADE);
  // IMPORTANT: do NOT apply a minimum floor here. A negative or zero Kelly
  // fraction means "edge is zero or negative — don't bet." Forcing it to
  // 30% of max would size up a losing edge, which is the opposite of what
  // Kelly is for. Return 0 so callers know to skip this setup.
  kellyFraction = Math.max(kellyFraction, 0);

  const dollarRisk = accountEquity * kellyFraction;

  return {
    kellyFraction: (kellyFraction * 100).toFixed(2) + "%",
    calculatedRisk: dollarRisk.toFixed(2),
    method: "Kelly Criterion (Half Kelly for safety)",
    safety: "Reduced to 50% Kelly for robustness",
    confluenceAdjustment: `Multiplied by ${confluenceFactor.toFixed(2)} confluence factor`,
  };
}

// ====================================================================
// VOLATILITY-ADJUSTED SIZING
// ====================================================================

export function volatilityAdjustedSize(params) {
  const {
    accountEquity,
    atr,
    averageAtr,
    confluenceScore,
    regime,
  } = params;

  const volatilityRatio = atr / averageAtr;
  let volatilityMultiplier = 1.0;

  // High volatility = smaller positions
  if (volatilityRatio > 1.5) {
    volatilityMultiplier = 0.5; // Half size in high volatility
  } else if (volatilityRatio > 1.2) {
    volatilityMultiplier = 0.7; // 70% size in elevated vol
  } else if (volatilityRatio < 0.6) {
    volatilityMultiplier = 1.3; // 130% size in low volatility
  }

  const baseSize = calculatePositionSize({
    accountEquity,
    confluenceScore,
    regime,
    entrySL:    0.01, // Placeholder
    entryPrice: 100,  // Placeholder
  });

  const adjustedSize = baseSize.positionSize * volatilityMultiplier;

  return {
    baseSize:            baseSize.positionSize,
    volatilityRatio:     volatilityRatio.toFixed(2),
    volatilityMultiplier: volatilityMultiplier.toFixed(2),
    adjustedSize:        adjustedSize.toFixed(2),
    reasoning:           `ATR ${atr.toFixed(2)} vs average ${averageAtr.toFixed(2)} (${volatilityRatio.toFixed(2)}x)`,
  };
}

// ====================================================================
// POSITION SIZING RECOMMENDATION
// ====================================================================

export function getSizingRecommendation(setup) {
  const {
    confluenceScore,
    regime,
    volatility,
    riskRewardRatio,
    entryType,
  } = setup;

  let recommendation = "";
  let aggressiveness = 0; // -100 to +100

  // Confluence factor
  if (confluenceScore >= 85) {
    recommendation += "✅ Very high confluence — aggressive sizing\n";
    aggressiveness += 40;
  } else if (confluenceScore >= 70) {
    recommendation += "✅ Strong setup — normal sizing\n";
    aggressiveness += 20;
  } else if (confluenceScore >= 55) {
    recommendation += "⚠️ Adequate confluence — conservative sizing\n";
    aggressiveness -= 10;
  } else {
    recommendation += "❌ Weak confluence — minimal sizing\n";
    aggressiveness -= 40;
  }

  // Regime factor
  if (regime === "trending_strong") {
    recommendation += "✅ Trending market — can increase size\n";
    aggressiveness += 15;
  } else if (regime === "high_volatility") {
    recommendation += "⚠️ High volatility — reduce size significantly\n";
    aggressiveness -= 30;
  } else if (regime === "risk_off") {
    recommendation += "⚠️ Risk-off sentiment — reduce size\n";
    aggressiveness -= 20;
  }

  // Risk/reward factor
  if (riskRewardRatio > 2.5) {
    recommendation += "✅ Excellent R:R ratio (>2.5) — can size up\n";
    aggressiveness += 15;
  } else if (riskRewardRatio < 1.5) {
    recommendation += "❌ Poor R:R ratio (<1.5) — reduce size\n";
    aggressiveness -= 20;
  }

  // Volatility factor
  if (volatility > 1.5) {
    recommendation += "⚠️ Elevated volatility — tighter sizing\n";
    aggressiveness -= 25;
  }

  // Final sizing tier
  let finalTier = "STANDARD";
  if      (aggressiveness >  50) finalTier = "ELITE";
  else if (aggressiveness >  20) finalTier = "STRONG";
  else if (aggressiveness < -40) finalTier = "WEAK";
  else if (aggressiveness < -15) finalTier = "MARGINAL";

  return {
    recommendation,
    aggressiveness:  Math.max(-100, Math.min(100, aggressiveness)),
    suggestedTier:   finalTier,
    sizeMultiplier:  SIZING_TIERS[finalTier]?.riskMultiplier || 1.0,
  };
}

// ====================================================================
// EXPORT SIZING ADJUSTMENT FOR EXECUTION
// ====================================================================

export function applySizingToExecution(baseSize, confluenceScore, regime, volatility) {
  const multiplier = (SIZING_TIERS[getConfluenceTier(confluenceScore)]?.riskMultiplier || 1.0)
    * (REGIME_MULTIPLIERS[regime]?.baseMultiplier || 1.0)
    * (volatility > 1.5 ? 0.7 : 1.0);

  return {
    finalSize:       (baseSize * multiplier).toFixed(4),
    baseSize,
    appliedMultiplier: multiplier.toFixed(2),
    breakdown: {
      confluenceMultiplier: SIZING_TIERS[getConfluenceTier(confluenceScore)]?.riskMultiplier || 1.0,
      regimeMultiplier:     REGIME_MULTIPLIERS[regime]?.baseMultiplier || 1.0,
      volatilityMultiplier: volatility > 1.5 ? 0.7 : 1.0,
    },
  };
}

function getConfluenceTier(confluenceScore) {
  if (confluenceScore >= 85) return "ELITE";
  if (confluenceScore >= 70) return "STRONG";
  if (confluenceScore >= 55) return "STANDARD";
  if (confluenceScore >= 40) return "MARGINAL";
  return "WEAK";
}

export { SIZING_TIERS, REGIME_MULTIPLIERS, ACCOUNT_CONSTRAINTS };
