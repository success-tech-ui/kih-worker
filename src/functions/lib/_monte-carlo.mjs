import { getStore } from "../../shims/blobs-kv-shim.mjs";

// ============================================================
// MONTE CARLO VALIDATION ENGINE v1.0
// Institutional-grade historical simulation
// Tests strategy robustness against 1000-10000 trade sequences
// ============================================================

const STORE = "kih-trades";

async function blobStore() {
  return getStore(STORE);
}

// ====================================================================
// TRADE SEQUENCE ANALYSIS
// ====================================================================

export async function analyzeHistoricalTrades() {
  const store = await blobStore();
  
  try {
    const journal = await store.get("trade-journal", { type: "json" }) || [];
    if (!journal.length) {
      return { error: "Insufficient trade history", tradesNeeded: 50, tradesAvailable: 0 };
    }

    // Extract closed trades only
    const closedTrades = journal.filter(t => t.status === "closed" && t.pnl !== undefined);
    if (closedTrades.length < 20) {
      return { 
        error: "Insufficient closed trades", 
        tradesNeeded: 50, 
        tradesAvailable: closedTrades.length 
      };
    }

    // Calculate statistics
    const returns = closedTrades.map(t => ({
      pnl: t.pnl,
      riskRatio: t.riskRatio || 1.0,
      winSize: t.pnl > 0 ? t.pnl : 0,
      lossSize: t.pnl < 0 ? Math.abs(t.pnl) : 0,
      duration: t.durationHours || 1,
      setup: t.setupType || "unknown",
    }));

    return {
      ok: true,
      tradeCount: closedTrades.length,
      returns,
      baseStats: calculateBaseStatistics(returns),
    };
  } catch (e) {
    return { error: `Failed to load trades: ${e.message}` };
  }
}

function calculateBaseStatistics(returns) {
  const wins = returns.filter(r => r.pnl > 0);
  const losses = returns.filter(r => r.pnl < 0);
  const totalPnl = returns.reduce((sum, r) => sum + r.pnl, 0);
  const avgTrade = totalPnl / returns.length;
  const winRate = wins.length / returns.length;
  const avgWin = wins.length > 0 ? wins.reduce((sum, r) => sum + r.pnl, 0) / wins.length : 0;
  const avgLoss = losses.length > 0 ? losses.reduce((sum, r) => sum + r.pnl, 0) / losses.length : 0;
  const profitFactor = avgWin * wins.length / (Math.abs(avgLoss) * losses.length || 1);
  const expectancy = avgWin * winRate + avgLoss * (1 - winRate);

  return {
    totalTrades: returns.length,
    totalPnl,
    avgTrade,
    wins: wins.length,
    losses: losses.length,
    winRate: (winRate * 100).toFixed(2) + "%",
    avgWin: avgWin.toFixed(2),
    avgLoss: avgLoss.toFixed(2),
    profitFactor: profitFactor.toFixed(2),
    expectancy: expectancy.toFixed(2),
  };
}

// ====================================================================
// MONTE CARLO SIMULATION
// ====================================================================

export function runMonteCarloSimulation(returns, simulations = 5000) {
  const pnlSequences = returns.map(r => r.pnl);
  const results = [];

  for (let sim = 0; sim < simulations; sim++) {
    // Shuffle trades randomly
    const shuffled = shuffleArray([...pnlSequences]);
    
    let equity = 100; // Starting with 100 units
    let maxDrawdown = 0;
    let peak = 100;
    const path = [equity];

    for (const pnl of shuffled) {
      equity += pnl;
      path.push(equity);

      if (equity > peak) peak = equity;
      const drawdown = ((peak - equity) / peak) * 100;
      maxDrawdown = Math.max(maxDrawdown, drawdown);
    }

    const finalEquity = equity;
    const totalReturn = ((finalEquity - 100) / 100) * 100;
    const ruin = finalEquity <= 0;

    results.push({
      finalEquity,
      totalReturn,
      maxDrawdown,
      ruin,
      path,
    });
  }

  // Analyze results
  const analysis = {
    simulations,
    riskOfRuin: (results.filter(r => r.ruin).length / simulations * 100).toFixed(2) + "%",
    avgFinalEquity: (results.reduce((sum, r) => sum + r.finalEquity, 0) / simulations).toFixed(2),
    worstCase: Math.min(...results.map(r => r.finalEquity)).toFixed(2),
    bestCase: Math.max(...results.map(r => r.finalEquity)).toFixed(2),
    percentile95Drawdown: getPercentile(results.map(r => r.maxDrawdown), 95).toFixed(2) + "%",
    percentile99Drawdown: getPercentile(results.map(r => r.maxDrawdown), 99).toFixed(2) + "%",
    medianReturn: getPercentile(results.map(r => r.totalReturn), 50).toFixed(2) + "%",
  };

  return {
    analysis,
    samplePaths: results.slice(0, 100), // First 100 paths for visualization
    fullResults: results,
  };
}

function shuffleArray(array) {
  for (let i = array.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [array[i], array[j]] = [array[j], array[i]];
  }
  return array;
}

function getPercentile(arr, p) {
  const sorted = [...arr].sort((a, b) => a - b);
  const index = (p / 100) * (sorted.length - 1);
  const lower = Math.floor(index);
  const upper = Math.ceil(index);
  const weight = index - lower;
  return sorted[lower] * (1 - weight) + sorted[upper] * weight;
}

// ====================================================================
// WALK-FORWARD TESTING
// ====================================================================

export function runWalkForwardTest(returns, windowSize = 30, stepSize = 10) {
  const results = [];
  
  for (let i = 0; i + windowSize <= returns.length; i += stepSize) {
    const window = returns.slice(i, i + windowSize);
    const stats = calculateBaseStatistics(window);
    const outOfSample = returns.slice(i + windowSize, i + windowSize + stepSize);
    
    let outOfSamplePnl = outOfSample.reduce((sum, r) => sum + r.pnl, 0);
    let outOfSampleWinRate = outOfSample.filter(r => r.pnl > 0).length / outOfSample.length;

    results.push({
      window: { start: i, end: i + windowSize },
      inSampleStats: stats,
      outOfSamplePnl: outOfSamplePnl.toFixed(2),
      outOfSampleWinRate: (outOfSampleWinRate * 100).toFixed(2) + "%",
      overfitted: Math.abs(parseFloat(stats.winRate) - outOfSampleWinRate * 100) > 10,
    });
  }

  const avgOverfit = results.filter(r => r.overfitted).length / results.length;

  return {
    walkForwardResults: results,
    overfitRisk: (avgOverfit * 100).toFixed(2) + "%",
    recommendation: avgOverfit > 0.3 
      ? "⚠️ High overfit risk detected — adjust parameters"
      : "✅ Model appears robust across periods",
  };
}

// ====================================================================
// REGIME-SPECIFIC VALIDATION
// ====================================================================

export function testByRegime(returns, regimes) {
  const results = {};

  for (const regime of Object.keys(regimes)) {
    const tradesInRegime = returns.filter(r => r.regime === regime);
    if (!tradesInRegime.length) continue;

    const stats = calculateBaseStatistics(tradesInRegime);
    results[regime] = {
      tradeCount: tradesInRegime.length,
      stats,
      performance: parseFloat(stats.profitFactor) > 1.5 ? "strong" : "weak",
    };
  }

  return results;
}

// ====================================================================
// SETUP-SPECIFIC VALIDATION
// ====================================================================

export function testBySetup(returns) {
  const bySetup = {};

  for (const trade of returns) {
    const setup = trade.setup || "unknown";
    if (!bySetup[setup]) {
      bySetup[setup] = [];
    }
    bySetup[setup].push(trade);
  }

  const results = {};
  for (const [setup, trades] of Object.entries(bySetup)) {
    const stats = calculateBaseStatistics(trades);
    results[setup] = {
      tradeCount: trades.length,
      stats,
      winRate: parseFloat(stats.winRate),
      profitFactor: parseFloat(stats.profitFactor),
      recommendation: parseFloat(stats.profitFactor) < 1.0
        ? "❌ This setup is NOT profitable — disable it"
        : parseFloat(stats.profitFactor) < 1.5
          ? "⚠️ Marginal setup — requires very high confluence"
          : "✅ Solid setup — can trade normally",
    };
  }

  return results;
}

// ====================================================================
// COMPREHENSIVE REPORT
// ====================================================================

export async function runFullValidationSuite() {
  try {
    const tradingData = await analyzeHistoricalTrades();
    if (tradingData.error) {
      return {
        ok: false,
        error: tradingData.error,
        message: `Need ${tradingData.tradesNeeded} closed trades, have ${tradingData.tradesAvailable}`,
      };
    }

    const baseStats = tradingData.baseStats;
    const monteCarlo = runMonteCarloSimulation(tradingData.returns, 5000);
    const walkForward = runWalkForwardTest(tradingData.returns);
    const bySetup = testBySetup(tradingData.returns);

    return {
      ok: true,
      timestamp: new Date().toISOString(),
      baselineStatistics: baseStats,
      monteCarloAnalysis: monteCarlo.analysis,
      walkForwardAnalysis: {
        overfitRisk: walkForward.overfitRisk,
        recommendation: walkForward.recommendation,
      },
      setupAnalysis: bySetup,
      overallRecommendation: getOverallRecommendation(baseStats, monteCarlo.analysis, walkForward, bySetup),
      reportUrl: "/validation-report",
    };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

function getOverallRecommendation(baseStats, monteCarloStats, walkForward, setupAnalysis) {
  const issues = [];
  const strengths = [];

  // Check base statistics
  if (parseFloat(baseStats.winRate) > 55) {
    strengths.push("✅ Win rate above 55%");
  } else {
    issues.push("⚠️ Win rate below 55% — need larger stops or better entries");
  }

  if (parseFloat(baseStats.profitFactor) > 1.5) {
    strengths.push("✅ Strong profit factor (>1.5)");
  } else {
    issues.push("⚠️ Weak profit factor — losses too large relative to wins");
  }

  // Check Monte Carlo
  if (parseFloat(monteCarloStats.riskOfRuin) < 5) {
    strengths.push("✅ Low risk of ruin (<5%)");
  } else if (parseFloat(monteCarloStats.riskOfRuin) > 20) {
    issues.push("🔴 CRITICAL: Risk of ruin >20% — reduce leverage or improve edge");
  } else {
    issues.push("⚠️ Moderate risk of ruin — consider smaller position sizing");
  }

  // Check walk-forward
  if (parseFloat(walkForward.overfitRisk) > 30) {
    issues.push("🔴 CRITICAL: High overfit risk detected — model not generalizing");
  } else if (parseFloat(walkForward.overfitRisk) > 10) {
    issues.push("⚠️ Some overfit detected — loosen parameters slightly");
  } else {
    strengths.push("✅ Good model stability across periods");
  }

  // Check setup performance
  const unprofitableSetups = Object.entries(setupAnalysis)
    .filter(([, data]) => parseFloat(data.profitFactor) < 1.0)
    .map(([name]) => name);

  if (unprofitableSetups.length > 0) {
    issues.push(`🔴 Disable these unprofitable setups: ${unprofitableSetups.join(", ")}`);
  } else {
    strengths.push("✅ All active setups are profitable");
  }

  return {
    status: issues.filter(i => i.includes("🔴")).length > 0 ? "needs_revision" : "approved",
    strengths,
    issues,
    actionItems: issues,
    systemReady: issues.filter(i => i.includes("🔴")).length === 0,
  };
}

