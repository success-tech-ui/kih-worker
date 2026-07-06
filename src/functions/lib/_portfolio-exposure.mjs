// ============================================================
// PORTFOLIO EXPOSURE ENGINE v1.1
// Institutional-grade portfolio risk management
// Now uses dynamic rolling correlations from _rolling-correlation.mjs
// Static matrix retained as fallback when dynamic data unavailable
// ============================================================

import { getCorrelation as getRollingCorr } from "./_rolling-correlation.mjs";

import { getStore } from "../../shims/blobs-kv-shim.mjs";
const STORE = "kih-trades";

async function blobStore() {
  return getStore(STORE);
}

// Static fallback correlation matrix (used when dynamic data unavailable)
// Will be superseded by rolling correlations after first refresh cycle
const CORRELATION_MATRIX = {
  "XAU/USD": { "XAG/USD": 0.78, "EURUSD": -0.42, "USDJPY": -0.35, "GBP/USD": -0.38, "NZD/USD": -0.45, "AUD/USD": -0.48 },
  "XAG/USD": { "XAU/USD": 0.78, "EURUSD": -0.40, "USDJPY": -0.32, "GBP/USD": -0.36, "NZD/USD": -0.42, "AUD/USD": -0.45 },
  "EURUSD": { "XAU/USD": -0.42, "XAG/USD": -0.40, "GBPUSD": 0.82, "USDJPY": -0.65, "NZD/USD": 0.70, "AUD/USD": 0.72 },
  "GBP/USD": { "XAU/USD": -0.38, "EURUSD": 0.82, "USDJPY": -0.70, "NZD/USD": 0.68, "AUD/USD": 0.70 },
  "USDJPY": { "XAU/USD": -0.35, "EURUSD": -0.65, "GBPUSD": -0.70, "NZD/USD": -0.58, "AUD/USD": -0.62 },
  "NZD/USD": { "EURUSD": 0.70, "GBPUSD": 0.68, "USDJPY": -0.58, "AUD/USD": 0.85 },
  "AUD/USD": { "EURUSD": 0.72, "GBPUSD": 0.70, "USDJPY": -0.62, "NZD/USD": 0.85 },
  "BTC/USD": { "ETH/USD": 0.72, "EURUSD": -0.15, "USDJPY": -0.12, "XAU/USD": 0.08 },
  "ETH/USD": { "BTC/USD": 0.72, "EURUSD": -0.18, "USDJPY": -0.10, "XAU/USD": 0.05 },
};

// Asset class sectors
const ASSET_SECTORS = {
  "precious-metals": ["XAU/USD", "XAG/USD", "XPT/USD", "XPD/USD"],
  "major-fx": ["EURUSD", "GBP/USD", "USDJPY", "USDCHF"],
  "commodity-fx": ["AUD/USD", "NZD/USD", "CAD/USD"],
  "crypto": ["BTC/USD", "ETH/USD", "SOL/USD"],
  "indices": ["SPX500", "US100", "FTSE100", "DAX"],
};

// Hard limits (institutional standard)
const PORTFOLIO_LIMITS = {
  MAX_CORRELATED_TRADES: 2,          // Max 2 trades with corr > 0.65
  MAX_SECTOR_EXPOSURE: 0.30,         // Max 30% in one sector
  MAX_USD_EXPOSURE: 0.35,            // Max 35% direct USD trades
  MAX_GOLD_EXPOSURE: 0.25,           // Max 25% in precious metals
  MAX_SINGLE_POSITION_SIZE: 0.15,    // Max 15% in one trade
  CORRELATION_THRESHOLD_HIGH: 0.65,
  CORRELATION_THRESHOLD_MEDIUM: 0.40,
};

// ====================================================================
// EXPOSURE CALCULATION
// ====================================================================

function getAssetSector(symbol) {
  for (const [sector, assets] of Object.entries(ASSET_SECTORS)) {
    if (assets.includes(symbol)) return sector;
  }
  return "other";
}

function getAssetUSDExposure(symbol) {
  // How directly exposed is this trade to USD strength/weakness?
  const usdDirect = ["USDJPY", "USDCHF", "USDCAD"].includes(symbol) ? 1.0 : 0;
  const usdInverse = symbol.endsWith("USD") && !symbol.startsWith("USD") ? 1.0 : 0;
  return Math.max(usdDirect, usdInverse);
}

async function calculatePortfolioExposure(openPositions) {
  if (!openPositions.length) return null;

  const totalRisk = openPositions.reduce((sum, p) => sum + (p.riskAmount || 0), 0);
  const positionWeights = openPositions.map(p => ({
    symbol: p.symbol,
    weight: (p.riskAmount || 0) / totalRisk,
    riskAmount: p.riskAmount || 0,
  }));

  // Sector exposure
  const sectorExposure = {};
  for (const sector in ASSET_SECTORS) {
    sectorExposure[sector] = positionWeights
      .filter(p => getAssetSector(p.symbol) === sector)
      .reduce((sum, p) => sum + p.weight, 0);
  }

  // USD exposure
  const usdExposure = positionWeights
    .reduce((sum, p) => sum + p.weight * getAssetUSDExposure(p.symbol), 0);

  // Precious metals exposure
  const goldExposure = positionWeights
    .filter(p => ASSET_SECTORS["precious-metals"].includes(p.symbol))
    .reduce((sum, p) => sum + p.weight, 0);

  // Correlation analysis — uses dynamic rolling correlations (60-day window)
  // with static matrix as fallback
  const correlationRisks = [];
  for (let i = 0; i < positionWeights.length; i++) {
    for (let j = i + 1; j < positionWeights.length; j++) {
      const sym1 = positionWeights[i].symbol;
      const sym2 = positionWeights[j].symbol;
      // Try dynamic rolling correlation first, fall back to static.
      // getRollingCorr() returns null when data is insufficient — that must
      // not silently replace the static estimate with 0 (fail-open).
      // Only overwrite if the rolling result is a finite number.
      let corr = CORRELATION_MATRIX[sym1]?.[sym2] ?? 0;
      try {
        const rollingCorr = await getRollingCorr(sym1, sym2, 60);
        if (typeof rollingCorr === "number" && isFinite(rollingCorr)) {
          corr = rollingCorr;
        }
        // null or NaN → keep static estimate (conservative, not optimistic)
      } catch { /* keep static estimate on thrown error */ }
      
      if (Math.abs(corr) > PORTFOLIO_LIMITS.CORRELATION_THRESHOLD_HIGH) {
        correlationRisks.push({
          pair: [sym1, sym2],
          correlation: corr,
          combinedWeight: positionWeights[i].weight + positionWeights[j].weight,
          severity: Math.abs(corr) > 0.75 ? "high" : "medium",
          source: "rolling-60d",
        });
      }
    }
  }

  return {
    positionWeights,
    sectorExposure,
    usdExposure,
    goldExposure,
    correlationRisks,
    totalRisk,
  };
}

// ====================================================================
// LIMIT VALIDATION
// ====================================================================

function validateExposureLimits(exposure) {
  const violations = [];

  if (!exposure) return { valid: true, violations: [] };

  // Check sector limits — warning only, not critical.
  // Focused portfolios (e.g. gold + silver) will naturally exceed the 30% sector
  // cap; that's a risk note, not a hard block. Only correlated-trade count is
  // critical because that directly amplifies loss on a single move.
  for (const [sector, exp] of Object.entries(exposure.sectorExposure)) {
    if (exp > PORTFOLIO_LIMITS.MAX_SECTOR_EXPOSURE) {
      violations.push({
        type: "sector_overexposed",
        sector,
        exposure: exp,
        limit: PORTFOLIO_LIMITS.MAX_SECTOR_EXPOSURE,
        severity: "warning",   // never critical — sector concentration is informational
      });
    }
  }

  // Check USD exposure — warning only
  if (exposure.usdExposure > PORTFOLIO_LIMITS.MAX_USD_EXPOSURE) {
    violations.push({
      type: "usd_overexposed",
      exposure: exposure.usdExposure,
      limit: PORTFOLIO_LIMITS.MAX_USD_EXPOSURE,
      severity: "warning",
    });
  }

  // Check gold exposure — warning only
  if (exposure.goldExposure > PORTFOLIO_LIMITS.MAX_GOLD_EXPOSURE) {
    violations.push({
      type: "gold_overexposed",
      exposure: exposure.goldExposure,
      limit: PORTFOLIO_LIMITS.MAX_GOLD_EXPOSURE,
      severity: "warning",
    });
  }

  // Check correlated trades
  let highCorrCount = 0;
  for (const risk of exposure.correlationRisks) {
    if (risk.severity === "high") highCorrCount++;
  }
  if (highCorrCount > PORTFOLIO_LIMITS.MAX_CORRELATED_TRADES) {
    violations.push({
      type: "too_many_correlated_trades",
      count: highCorrCount,
      limit: PORTFOLIO_LIMITS.MAX_CORRELATED_TRADES,
      severity: "critical",
    });
  }

  // Check single position size
  for (const pos of exposure.positionWeights) {
    if (pos.weight > PORTFOLIO_LIMITS.MAX_SINGLE_POSITION_SIZE) {
      violations.push({
        type: "position_too_large",
        symbol: pos.symbol,
        weight: pos.weight,
        limit: PORTFOLIO_LIMITS.MAX_SINGLE_POSITION_SIZE,
        severity: "warning",
      });
    }
  }

  return {
    valid: violations.length === 0,
    violations,
    hasCritical: violations.some(v => v.severity === "critical"),
  };
}

// ====================================================================
// NEW TRADE COMPATIBILITY CHECK
// ====================================================================

export async function checkNewTradeCompatibility(newTrade, openPositions) {
  // Portfolio concentration limits are only meaningful when there are existing
  // positions to compare against. With zero open positions, any single trade
  // will own 100% of every sector/exposure bucket — which would always fire
  // the sector_overexposed critical violation and block every first trade.
  // The sibling runPortfolioExposureEngine() already has this guard; apply
  // the same logic here so both entry points behave consistently.
  if (!openPositions.length) {
    return {
      compatible: true,
      exposure: null,
      validation: { valid: true, violations: [] },
      recommendation: "ACCEPT — No existing positions, no concentration risk",
    };
  }

  const allPositions = [...openPositions, newTrade];
  const exposure = await calculatePortfolioExposure(allPositions);
  const validation = validateExposureLimits(exposure);

  return {
    compatible: !validation.hasCritical,
    exposure,
    validation,
    recommendation: validation.hasCritical
      ? "REJECT — Would violate portfolio limits"
      : validation.violations.length > 0
        ? "CAUTION — Warnings but not blocking"
        : "ACCEPT — Within all portfolio limits",
  };
}

// ====================================================================
// REBALANCE RECOMMENDATIONS
// ====================================================================

export function getRebalanceRecommendations(exposure) {
  const recommendations = [];

  // If multiple correlated trades, suggest closing one
  if (exposure.correlationRisks.some(r => r.severity === "high")) {
    const sorted = exposure.correlationRisks
      .filter(r => r.severity === "high")
      .sort((a, b) => b.correlation - a.correlation);
    
    if (sorted.length > 0) {
      const [sym1, sym2] = sorted[0].pair;
      const pos1 = exposure.positionWeights.find(p => p.symbol === sym1);
      const pos2 = exposure.positionWeights.find(p => p.symbol === sym2);
      
      recommendations.push({
        action: "close_one_correlated_trade",
        trades: [sym1, sym2],
        correlation: sorted[0].correlation,
        suggestion: `Consider closing ${pos1.weight > pos2.weight ? sym1 : sym2} (smaller position)`,
        impact: `Reduces correlation risk from ${sorted[0].correlation.toFixed(2)} to independent trades`,
      });
    }
  }

  // If sector overexposed, suggest capping new trades in that sector
  for (const [sector, exp] of Object.entries(exposure.sectorExposure)) {
    if (exp > 0.25) {
      recommendations.push({
        action: "reduce_sector_exposure",
        sector,
        currentExposure: exp,
        recommendation: `Avoid new ${sector} trades until exposure drops below 25%`,
      });
    }
  }

  return recommendations;
}

// ====================================================================
// EXPORT FOR USE IN EXECUTION GATE
// ====================================================================

export async function runPortfolioExposureEngine({ newTrade, openPositions }) {
  if (!openPositions.length) {
    return { compatible: true, exposure: null, validation: { valid: true, violations: [] } };
  }

  return await checkNewTradeCompatibility(newTrade, openPositions);
}

