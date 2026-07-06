// ============================================================
// REGIME DETECTION ENGINE v1.0
// Institutional-grade market regime classification
// Dynamically adjusts trade filters based on market conditions
// ============================================================

// Regime types with filter adjustments
const REGIMES = {
  TRENDING_STRONG: {
    id: "trending_strong",
    name: "Strong Trend",
    description: "Clear directional move, low volatility",
    characteristics: {
      adxMin: 30,                          // Strong ADX threshold
      dxHigherThanDi: true,                // DX > both DI lines
      volatilityRatio: [0.5, 1.2],        // Below normal to normal
      trendStrength: "high",
    },
    filterAdjustments: {
      MIN_ADX: 15,                        // Lower threshold, easier to trade
      MAX_ATR_STOP_DISTANCE: 2.0,         // Tighter stops work in trends
      CONFLUENCE_FLOOR: 45,               // Can trade lower confluence
      VOLUME_REQUIREMENT: 0.8,            // Normal volume OK
      HTF_GATE_STRICT: false,             // Can be more flexible
    },
    tradeType: "trend_following",
    riskLevel: "standard",
  },

  RANGING: {
    id: "ranging",
    name: "Range-Bound",
    description: "Price oscillating between support/resistance",
    characteristics: {
      adxMax: 20,                         // Low ADX (lack of trend)
      priceWithinRange: [0.3, 0.7],      // Trading in middle 40% of range
      supportResistanceTouches: 2,        // Multiple touches
      volatilityRatio: [0.4, 1.0],
    },
    filterAdjustments: {
      MIN_ADX: 8,                         // Very low threshold
      MAX_ATR_STOP_DISTANCE: 3.5,         // Wider stops in ranges
      CONFLUENCE_FLOOR: 55,               // Higher confluence required
      VOLUME_REQUIREMENT: 1.0,            // Need confirmation volume
      HTF_GATE_STRICT: true,              // Strict HTF validation
      AVOID_BREAKOUT_PATTERNS: true,      // Skip breakout setups
    },
    tradeType: "mean_reversion",
    riskLevel: "cautious",
  },

  HIGH_VOLATILITY: {
    id: "high_volatility",
    name: "High Volatility",
    description: "Elevated vol, sharp moves, wide swings",
    characteristics: {
      volatilityRatio: [1.5, 3.0],       // 1.5x to 3x average
      atr: "high",
      rsiExtreme: [10, 90],              // RSI near extremes
      recentPriceSwings: "sharp",
    },
    filterAdjustments: {
      MIN_ADX: 20,                        // Moderate threshold
      MAX_ATR_STOP_DISTANCE: 2.5,         // Tighter control
      CONFLUENCE_FLOOR: 60,               // Much higher confluence
      VOLUME_REQUIREMENT: 1.2,            // Need strong volume
      HTF_GATE_STRICT: true,              // Strict HTF check
      REDUCE_POSITION_SIZE: 0.7,          // 30% smaller sizes
    },
    tradeType: "volatility_aware",
    riskLevel: "high_caution",
  },

  RISK_ON: {
    id: "risk_on",
    name: "Risk-On Sentiment",
    description: "Positive economic outlook, equity bullish, commodities rising",
    characteristics: {
      equityIndex: "up",                 // Stock markets rallying
      volatilityIndex: "low",            // VIX low
      dollarTrend: "weak",               // DXY declining
      riskAssets: "bid",                 // Commodities, crypto bid
    },
    filterAdjustments: {
      MIN_ADX: 12,                        // Easier in risk-on
      CONFLUENCE_FLOOR: 40,               // Lower floor
      HTF_GATE_STRICT: false,             // Less strict
      AVOID_DOLLAR_WEAKNESS: false,      // Can trade dollar weakness
      FAVOR_COMMODITY_STRENGTH: true,
      FAVOR_CRYPTO: true,
    },
    tradeType: "growth_seeking",
    riskLevel: "aggressive",
  },

  RISK_OFF: {
    id: "risk_off",
    name: "Risk-Off Sentiment",
    description: "Defensive mode, equities sold, safe-haven bid",
    characteristics: {
      equityIndex: "down",               // Stocks falling
      volatilityIndex: "high",           // VIX elevated
      dollarTrend: "strong",             // DXY rising
      safeHavens: "bid",                 // Gold, JPY bid
    },
    filterAdjustments: {
      MIN_ADX: 25,                        // Higher threshold
      CONFLUENCE_FLOOR: 55,               // Much higher
      HTF_GATE_STRICT: true,              // Very strict
      REDUCE_POSITION_SIZE: 0.6,          // 40% smaller
      AVOID_CYCLICAL_EXPOSURE: true,     // Skip cyclicals
      FAVOR_SAFE_HAVENS: true,            // Gold, JPY, USD
    },
    tradeType: "defensive",
    riskLevel: "low_risk",
  },
};

// ====================================================================
// REGIME CLASSIFICATION
// ====================================================================

export function classifyRegime(technicalData, macroData, sentimentData) {
  // Handle null/undefined parameters gracefully
  macroData = macroData || {};
  sentimentData = sentimentData || {};
  
  const scores = {};

  // Score each regime based on inputs
  for (const [regimeKey, regime] of Object.entries(REGIMES)) {
    let score = 0;
    let evidencePoints = [];

    // Technical characteristics
    if (technicalData.adx !== undefined) {
      if (regime.id === "trending_strong" && technicalData.adx > 30) {
        score += 3;
        evidencePoints.push("ADX > 30 (strong trend)");
      } else if (regime.id === "ranging" && technicalData.adx < 20) {
        score += 3;
        evidencePoints.push("ADX < 20 (no trend)");
      } else if (regime.id === "high_volatility" && technicalData.volatilityRatio > 1.5) {
        score += 2;
        evidencePoints.push(`Volatility ${technicalData.volatilityRatio.toFixed(2)}x normal`);
      }
    }

    // Macro characteristics
    if (macroData.equityIndex !== undefined) {
      if (regime.id === "risk_on" && macroData.equityIndex > 0) {
        score += 2;
        evidencePoints.push("Equities rallying (risk-on)");
      } else if (regime.id === "risk_off" && macroData.equityIndex < 0) {
        score += 2;
        evidencePoints.push("Equities declining (risk-off)");
      }
    }

    if (macroData.dollarTrend !== undefined) {
      if (regime.id === "risk_on" && macroData.dollarTrend === "weak") {
        score += 1;
        evidencePoints.push("Dollar weakness (risk-on indicator)");
      } else if (regime.id === "risk_off" && macroData.dollarTrend === "strong") {
        score += 1;
        evidencePoints.push("Dollar strength (risk-off indicator)");
      }
    }

    // Sentiment
    if (sentimentData.vixLevel !== undefined) {
      if (regime.id === "high_volatility" && sentimentData.vixLevel > 20) {
        score += 2;
        evidencePoints.push(`VIX ${sentimentData.vixLevel} (elevated volatility)`);
      } else if (regime.id === "risk_off" && sentimentData.vixLevel > 20) {
        score += 1;
        evidencePoints.push(`VIX ${sentimentData.vixLevel} (fear/defensiveness)`);
      }
    }

    scores[regimeKey] = { score, evidencePoints };
  }

  // Find highest scoring regime
  const bestRegime = Object.entries(scores).reduce((best, [key, data]) =>
    data.score > best.score ? { key, ...data } : best,
    { key: null, score: 0, evidencePoints: [] }
  );

  return {
    detectedRegime: REGIMES[bestRegime.key] || null,
    confidence: Math.min(100, (bestRegime.score / 5) * 100), // Score out of 5 max
    evidence: bestRegime.evidencePoints,
    allScores: scores,
  };
}

// ====================================================================
// DYNAMIC FILTER ADJUSTMENT
// ====================================================================

export function getAdjustedFilters(baseFilters, regime) {
  if (!regime) return baseFilters;

  return {
    ...baseFilters,
    // Apply regime-specific adjustments
    ...(regime.filterAdjustments || {}),
    // Track which regime is active
    _activeRegime: regime.id,
    _regimeName: regime.name,
    _riskLevel: regime.riskLevel,
  };
}

// ====================================================================
// REGIME-AWARE TRADING PARAMETERS
// ====================================================================

export function getRegimeParameters(regime) {
  if (!regime) return null;

  const params = {
    regime: regime.name,
    tradeType: regime.tradeType,
    riskLevel: regime.riskLevel,
    recommendations: [],
  };

  // Build recommendations based on regime
  if (regime.id === "trending_strong") {
    params.recommendations = [
      "✅ Favor trend-following strategies",
      "✅ Follow-the-bounce entries work well",
      "✅ Can take slightly larger positions",
      "⚠️ Avoid counter-trend setups",
    ];
  } else if (regime.id === "ranging") {
    params.recommendations = [
      "✅ Use mean reversion at support/resistance",
      "✅ Wait for confirmation at levels",
      "✅ Tighter stops work better",
      "⚠️ Avoid breakout breakout patterns (fake-outs common)",
    ];
  } else if (regime.id === "high_volatility") {
    params.recommendations = [
      "✅ Trade only high-confluence setups",
      "✅ Reduce position size by 30%",
      "✅ Use tighter stops (2-2.5 ATR)",
      "⚠️ Avoid scalping (slippage risk)",
      "⚠️ Wait for confirmed reversals",
    ];
  } else if (regime.id === "risk_on") {
    params.recommendations = [
      "✅ Growth assets and commodities bid",
      "✅ Momentum strategies work",
      "✅ Can relax some confluence requirements",
      "⚠️ Avoid defensive sectors",
    ];
  } else if (regime.id === "risk_off") {
    params.recommendations = [
      "✅ Favor safe-haven assets (gold, JPY, USD)",
      "✅ Higher confluence required",
      "✅ Strict HTF validation",
      "✅ Smaller positions",
      "⚠️ Avoid cyclical exposure",
    ];
  }

  return params;
}

// ====================================================================
// SCHEDULE-AWARE REGIME UPDATES
// ====================================================================

// Call this at market open to detect regime for the session
export async function updateRegimeForSession(technicalData, macroData, sentimentData) {
  const detection = classifyRegime(technicalData, macroData, sentimentData);
  
  // Could store in Blobs for reference throughout session
  return {
    sessionRegime: detection,
    sessionParameters: getRegimeParameters(detection.detectedRegime),
    timestamp: new Date().toISOString(),
  };
}

// ====================================================================
// INTEGRATION WITH COMMITTEE
// ====================================================================

export function applyRegimeToCommitteeReview(committeeVerdict, regime) {
  // Adjust committee scoring based on regime
  if (!regime) return committeeVerdict;

  const adjusted = { ...committeeVerdict };

  // In risk-off, be more conservative
  if (regime.id === "risk_off") {
    adjusted.confluenceScore = Math.max(adjusted.confluenceScore - 5, 0);
    adjusted.recommendation = adjusted.recommendation === "go" ? "wait" : adjusted.recommendation;
  }

  // In high volatility, require higher confluence
  if (regime.id === "high_volatility") {
    adjusted.confluenceFloor = Math.max(adjusted.confluenceFloor || 55, 65);
  }

  // In trending, be more permissive
  if (regime.id === "trending_strong") {
    adjusted.confluenceScore = Math.min(adjusted.confluenceScore + 5, 100);
  }

  adjusted._regimeAdjusted = true;
  adjusted._appliedRegime = regime.id;

  return adjusted;
}

export { REGIMES };
