import { getStore } from "../../shims/blobs-kv-shim.mjs";

// ============================================================
// WEEKLY PERFORMANCE ANALYTICS ENGINE v1.0
// Institutional-grade performance tracking & auto-optimization
// Tracks and adjusts strategy weights based on historical performance
// ============================================================

const STORE = "kih-trades";

async function blobStore() {
  return getStore(STORE);
}

// ====================================================================
// PERFORMANCE TRACKING
// ====================================================================

export async function trackPerformanceByDimension() {
  const store = await blobStore();
  
  try {
    const journal = await store.get("trade-journal", { type: "json" }) || [];
    if (journal.length < 10) {
      return { error: "Insufficient trades", tradesAvailable: journal.length, needed: 10 };
    }

    // Get trades from last week
    const oneWeekAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
    const weekTrades = journal.filter(t => {
      const tradeDate = new Date(t.openTime || t.timestamp);
      return tradeDate > oneWeekAgo && t.status === "closed";
    });

    const allClosedTrades = journal.filter(t => t.status === "closed");

    return {
      ok: true,
      weeklyTrades: weekTrades.length,
      allTimeTrades: allClosedTrades.length,
      bySetup: analyzeBySetup(allClosedTrades),
      bySession: analyzeBySession(allClosedTrades),
      byAsset: analyzeByAsset(allClosedTrades),
      byWeekday: analyzeByWeekday(allClosedTrades),
      byOrderFlowPattern: analyzeByOrderFlowPattern(allClosedTrades),
      trendingTechniques: getTrendingTechniques(allClosedTrades),
    };
  } catch (e) {
    return { error: `Failed to analyze: ${e.message}` };
  }
}

// ====================================================================
// ANALYZE BY SETUP TYPE
// ====================================================================

function analyzeBySetup(trades) {
  const bySetup = {};

  for (const trade of trades) {
    const setup = trade.setupType || "unknown";
    if (!bySetup[setup]) {
      bySetup[setup] = {
        count: 0,
        wins: 0,
        losses: 0,
        totalPnl: 0,
        trades: [],
      };
    }

    bySetup[setup].count++;
    bySetup[setup].totalPnl += trade.pnl || 0;
    bySetup[setup].trades.push(trade);

    if (trade.pnl > 0) bySetup[setup].wins++;
    else if (trade.pnl < 0) bySetup[setup].losses++;
  }

  const results = {};
  for (const [setup, data] of Object.entries(bySetup)) {
    const winRate = (data.wins / data.count * 100).toFixed(1);
    const avgTrade = (data.totalPnl / data.count).toFixed(2);
    const profitFactor = calculateProfitFactor(data.trades);

    results[setup] = {
      tradeCount: data.count,
      winRate: parseFloat(winRate),
      avgTrade: parseFloat(avgTrade),
      totalPnl: parseFloat(data.totalPnl.toFixed(2)),
      profitFactor: parseFloat(profitFactor.toFixed(2)),
      recommendation: 
        profitFactor < 0.8 ? "❌ DISABLE — Unprofitable" :
        profitFactor < 1.2 ? "⚠️ REDUCE WEIGHT — Marginal performance" :
        profitFactor < 1.5 ? "✅ MAINTAIN — Solid setup" :
        "🟢 INCREASE WEIGHT — Excellent performer",
      weight: getOptimalWeight(profitFactor, data.count),
    };
  }

  return results;
}

// ====================================================================
// ANALYZE BY SESSION
// ====================================================================

function analyzeBySession(trades) {
  const sessions = {
    "asia": { hours: [0, 8], label: "Asia Session" },
    "london": { hours: [8, 16], label: "London Session" },
    "newyork": { hours: [13, 21], label: "New York Session" },
    "overlap": { hours: [13, 16], label: "London-NY Overlap" },
  };

  const bySession = {};

  for (const session of Object.keys(sessions)) {
    bySession[session] = {
      count: 0,
      wins: 0,
      losses: 0,
      totalPnl: 0,
      trades: [],
    };
  }

  for (const trade of trades) {
    const hour = new Date(trade.openTime || trade.timestamp).getUTCHours();
    let session = "asia";

    if (hour >= 13 && hour < 16) session = "overlap";
    else if (hour >= 13) session = "newyork";
    else if (hour >= 8) session = "london";

    bySession[session].count++;
    bySession[session].totalPnl += trade.pnl || 0;
    bySession[session].trades.push(trade);

    if (trade.pnl > 0) bySession[session].wins++;
    else if (trade.pnl < 0) bySession[session].losses++;
  }

  const results = {};
  for (const [session, data] of Object.entries(bySession)) {
    if (data.count === 0) continue;

    const winRate = (data.wins / data.count * 100).toFixed(1);
    const profitFactor = calculateProfitFactor(data.trades);

    results[session] = {
      sessionName: sessions[session].label,
      tradeCount: data.count,
      winRate: parseFloat(winRate),
      totalPnl: parseFloat(data.totalPnl.toFixed(2)),
      profitFactor: parseFloat(profitFactor.toFixed(2)),
      avgTrade: parseFloat((data.totalPnl / data.count).toFixed(2)),
      recommendation:
        profitFactor < 1.0 ? "⚠️ AVOID THIS SESSION" :
        profitFactor < 1.5 ? "🔶 OK BUT NOT BEST" :
        "✅ BEST SESSION — Focus trading here",
    };
  }

  return results;
}

// ====================================================================
// ANALYZE BY ASSET CLASS
// ====================================================================

function analyzeByAsset(trades) {
  const byAsset = {};

  for (const trade of trades) {
    const asset = trade.symbol || "unknown";
    if (!byAsset[asset]) {
      byAsset[asset] = {
        count: 0,
        wins: 0,
        losses: 0,
        totalPnl: 0,
        trades: [],
      };
    }

    byAsset[asset].count++;
    byAsset[asset].totalPnl += trade.pnl || 0;
    byAsset[asset].trades.push(trade);

    if (trade.pnl > 0) byAsset[asset].wins++;
    else if (trade.pnl < 0) byAsset[asset].losses++;
  }

  const results = {};
  for (const [asset, data] of Object.entries(byAsset)) {
    const winRate = (data.wins / data.count * 100).toFixed(1);
    const profitFactor = calculateProfitFactor(data.trades);

    results[asset] = {
      tradeCount: data.count,
      winRate: parseFloat(winRate),
      totalPnl: parseFloat(data.totalPnl.toFixed(2)),
      profitFactor: parseFloat(profitFactor.toFixed(2)),
      performance: profitFactor > 1.5 ? "strong" : profitFactor > 1.0 ? "solid" : "weak",
    };
  }

  return results;
}

// ====================================================================
// ANALYZE BY WEEKDAY
// ====================================================================

function analyzeByWeekday(trades) {
  const weekdays = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  const byDay = {};

  for (let i = 0; i < 7; i++) {
    byDay[weekdays[i]] = {
      count: 0,
      wins: 0,
      totalPnl: 0,
      trades: [],
    };
  }

  for (const trade of trades) {
    const day = new Date(trade.openTime || trade.timestamp).getUTCDay();
    const dayName = weekdays[day];

    byDay[dayName].count++;
    byDay[dayName].totalPnl += trade.pnl || 0;
    byDay[dayName].trades.push(trade);

    if (trade.pnl > 0) byDay[dayName].wins++;
  }

  const results = {};
  for (const [day, data] of Object.entries(byDay)) {
    if (data.count === 0) continue;

    const winRate = (data.wins / data.count * 100).toFixed(1);
    const profitFactor = calculateProfitFactor(data.trades);

    results[day] = {
      tradeCount: data.count,
      winRate: parseFloat(winRate),
      totalPnl: parseFloat(data.totalPnl.toFixed(2)),
      profitFactor: parseFloat(profitFactor.toFixed(2)),
    };
  }

  return results;
}

// ====================================================================
// ANALYZE BY ORDER-FLOW PATTERN
// ====================================================================

function analyzeByOrderFlowPattern(trades) {
  const patterns = {};

  for (const trade of trades) {
    const pattern = trade.orderFlowPattern || "mixed";
    if (!patterns[pattern]) {
      patterns[pattern] = {
        count: 0,
        wins: 0,
        totalPnl: 0,
        trades: [],
      };
    }

    patterns[pattern].count++;
    patterns[pattern].totalPnl += trade.pnl || 0;
    patterns[pattern].trades.push(trade);

    if (trade.pnl > 0) patterns[pattern].wins++;
  }

  const results = {};
  for (const [pattern, data] of Object.entries(patterns)) {
    const winRate = (data.wins / data.count * 100).toFixed(1);
    const profitFactor = calculateProfitFactor(data.trades);

    results[pattern] = {
      tradeCount: data.count,
      winRate: parseFloat(winRate),
      totalPnl: parseFloat(data.totalPnl.toFixed(2)),
      profitFactor: parseFloat(profitFactor.toFixed(2)),
      recommendation:
        profitFactor < 1.0 ? "❌ Skip this pattern" :
        profitFactor > 1.8 ? "🟢 Prioritize this pattern" :
        "✅ Good pattern",
    };
  }

  return results;
}

// ====================================================================
// TRENDING TECHNIQUES (What's Working Now)
// ====================================================================

function getTrendingTechniques(trades) {
  const lastMonthTrades = trades.filter(t => {
    const tradeDate = new Date(t.openTime || t.timestamp);
    const oneMonthAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    return tradeDate > oneMonthAgo;
  });

  const trending = [];

  // Best performing setups
  const bySetup = {};
  for (const trade of lastMonthTrades) {
    const setup = trade.setupType || "unknown";
    if (!bySetup[setup]) bySetup[setup] = [];
    bySetup[setup].push(trade);
  }

  for (const [setup, setupTrades] of Object.entries(bySetup)) {
    const pf = calculateProfitFactor(setupTrades);
    if (pf > 1.3) {
      trending.push({
        type: "setup",
        name: setup,
        profitFactor: parseFloat(pf.toFixed(2)),
        reason: "High profitability this month",
      });
    }
  }

  return trending.sort((a, b) => b.profitFactor - a.profitFactor).slice(0, 5);
}

// ====================================================================
// HELPER FUNCTIONS
// ====================================================================

function calculateProfitFactor(trades) {
  const wins = trades.filter(t => (t.pnl || 0) > 0).reduce((sum, t) => sum + (t.pnl || 0), 0);
  const losses = Math.abs(
    trades.filter(t => (t.pnl || 0) < 0).reduce((sum, t) => sum + (t.pnl || 0), 0)
  );

  return losses === 0 ? (wins > 0 ? 10.0 : 1.0) : wins / losses;
}

function getOptimalWeight(profitFactor, tradeCount) {
  // Higher PF and more trades = higher weight
  const pfWeight = Math.min(profitFactor / 2.0, 1.0); // Cap at 1.0
  const countWeight = Math.min(tradeCount / 50, 1.0); // Cap at 50 trades

  return parseFloat((pfWeight * 0.7 + countWeight * 0.3).toFixed(2));
}

// ====================================================================
// AUTO-ADJUST FILTER WEIGHTS
// ====================================================================

export async function getAutoAdjustmentRecommendations(performanceData) {
  if (!performanceData.ok) return null;

  const adjustments = {
    setupWeights: {},
    sessionPreference: null,
    assetFocus: [],
    disablePatterns: [],
    prioritizePatterns: [],
  };

  // Setup adjustments
  for (const [setup, stats] of Object.entries(performanceData.bySetup)) {
    if (stats.profitFactor < 0.8) {
      adjustments.setupWeights[setup] = { action: "DISABLE", reason: "Unprofitable" };
    } else if (stats.profitFactor > 1.8) {
      adjustments.setupWeights[setup] = { action: "INCREASE_WEIGHT", weight: 1.5 };
    } else if (stats.profitFactor < 1.2) {
      adjustments.setupWeights[setup] = { action: "REDUCE_WEIGHT", weight: 0.7 };
    }
  }

  // Session preference
  const bestSession = Object.entries(performanceData.bySession).reduce((best, [session, stats]) =>
    stats.profitFactor > best.pf ? { session, pf: stats.profitFactor } : best,
    { session: null, pf: 0 }
  );

  if (bestSession.pf > 1.5) {
    adjustments.sessionPreference = {
      bestSession: bestSession.session,
      profitFactor: bestSession.pf,
      recommendation: `Focus trading during this session`,
    };
  }

  // Asset focus
  for (const [asset, stats] of Object.entries(performanceData.byAsset)) {
    if (stats.profitFactor > 1.5 && stats.tradeCount >= 5) {
      adjustments.assetFocus.push({
        asset,
        profitFactor: stats.profitFactor,
        strength: "strong",
      });
    }
  }

  // order-flow patterns
  for (const [pattern, stats] of Object.entries(performanceData.byOrderFlowPattern)) {
    if (stats.profitFactor < 0.9) {
      adjustments.disablePatterns.push(pattern);
    } else if (stats.profitFactor > 1.8) {
      adjustments.prioritizePatterns.push(pattern);
    }
  }

  return adjustments;
}

// ====================================================================
// WEEKLY REPORT
// ====================================================================

export async function generateWeeklyReport() {
  const perf = await trackPerformanceByDimension();
  if (!perf.ok) return { error: perf.error };

  const adjustments = await getAutoAdjustmentRecommendations(perf);

  return {
    timestamp: new Date().toISOString(),
    period: "Last 7 days to all-time",
    weeklyTradeCount: perf.weeklyTrades,
    allTimeTradeCount: perf.allTimeTrades,
    performance: {
      bySetup: perf.bySetup,
      bySession: perf.bySession,
      byAsset: perf.byAsset,
      byWeekday: perf.byWeekday,
      byOrderFlowPattern: perf.byOrderFlowPattern,
    },
    trendingTechniques: perf.trendingTechniques,
    recommendations: adjustments,
    nextSteps: generateNextSteps(adjustments),
  };
}

function generateNextSteps(adjustments) {
  const steps = [];

  if (Object.keys(adjustments.setupWeights).length > 0) {
    steps.push(`Update ${Object.keys(adjustments.setupWeights).length} setup weights`);
  }

  if (adjustments.sessionPreference) {
    steps.push(`Focus trading on ${adjustments.sessionPreference.bestSession}`);
  }

  if (adjustments.assetFocus.length > 0) {
    steps.push(`Prioritize trading: ${adjustments.assetFocus.map(a => a.asset).join(", ")}`);
  }

  if (adjustments.disablePatterns.length > 0) {
    steps.push(`Disable unprofitable patterns: ${adjustments.disablePatterns.join(", ")}`);
  }

  if (adjustments.prioritizePatterns.length > 0) {
    steps.push(`Prioritize high-performing patterns: ${adjustments.prioritizePatterns.join(", ")}`);
  }

  return steps;
}

export { calculateProfitFactor, getOptimalWeight };
