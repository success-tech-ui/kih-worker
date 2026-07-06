import { getStore } from "../../shims/blobs-kv-shim.mjs";

// Intel Backtesting Module
// Logs every trade with its intel context + final outcome
// Used to answer: Does COT alignment improve win rate? Which news sentiment most predictive?

const STORE_NAME = "kih-intel-backtest";

/**
 * Record a trade execution with full intel context
 * Called by execute.mjs after trade placement
 * 
 * @param {object} trade - { symbol, direction, entry, stop, tp1, grade, intelApplied, ...}
 * @param {string} accountKey - which account
 * @param {object} intel - intel data { calendar, news, positioning, retail }
 * @returns {object} { ok, backtestId, recorded }
 */
export async function recordIntelTrade(trade, accountKey, intel) {
  try {
    const store = getStore(STORE_NAME);

    const tradeId = `${accountKey}:${trade.symbol}:${Date.now()}`;
    const record = {
      id: tradeId,
      accountKey,
      timestamp: new Date().toISOString(),
      trade: {
        symbol: trade.symbol,
        direction: trade.direction,
        entry: trade.entry,
        stop: trade.stop,
        tp1: trade.tp1,
        tp2: trade.tp2,
        grade: trade.grade,
        baseGrade: trade.baseGrade || null,
        intelApplied: trade.intelApplied?.signals || null
      },
      intel: {
        calendar: {
          safe: intel?.marketStatus?.calendar?.safe,
          nextImpact: intel?.marketStatus?.calendar?.nextHighImpact,
          minutesToImpact: intel?.marketStatus?.calendar?.minutesToImpact
        },
        news: {
          sentiment: intel?.marketStatus?.news?.sentiment,
          riskLevel: intel?.marketStatus?.news?.riskLevel,
          headlineCount: intel?.marketStatus?.news?.headlineCount
        },
        positioning: {
          gold: intel?.marketStatus?.positioning?.gold,
          currencies: intel?.marketStatus?.positioning?.currencies
        },
        retail: {
          extreme: intel?.retail?.mostExtreme?.symbol,
          extremity: intel?.retail?.mostExtreme?.extremity,
          shouldFade: intel?.retail?.shouldFade
        }
      },
      status: "open",
      placedAt: new Date().toISOString(),
      closedAt: null,
      outcome: null, // Will be filled when trade closes
      profitLoss: null,
      profitLossPercent: null
    };

    // Store the trade record
    await store.set(tradeId, JSON.stringify(record), { type: "json" });

    // Add to index for easy retrieval
    const indexKey = `index:${accountKey}:${new Date().toISOString().slice(0, 10)}`;
    let index = [];
    try {
      const existing = await store.get(indexKey, { type: "json" });
      if (existing) index = JSON.parse(existing) || [];
    } catch {}
    index.push(tradeId);
    await store.set(indexKey, JSON.stringify(index));

    console.log(`[INTEL BACKTEST] Trade recorded: ${tradeId}`);
    return { ok: true, backtestId: tradeId, recorded: record };
  } catch (e) {
    console.warn("[INTEL BACKTEST] Failed to record trade:", e.message);
    return { ok: false, error: e.message };
  }
}

/**
 * Close/update a trade with final outcome
 * Called by monitor-positions.mjs or manual close
 * 
 * @param {string} tradeId - from recordIntelTrade
 * @param {object} outcome - { closedAt, exitPrice, profitLoss, profitLossPercent, reason }
 */
export async function closeIntelTrade(tradeId, outcome) {
  try {
    const store = getStore(STORE_NAME);

    let record = null;
    try {
      const data = await store.get(tradeId, { type: "json" });
      record = typeof data === "string" ? JSON.parse(data) : data;
    } catch {
      console.warn(`[INTEL BACKTEST] Trade ${tradeId} not found`);
      return { ok: false, error: "Trade not found" };
    }

    record.status = "closed";
    record.closedAt = outcome.closedAt || new Date().toISOString();
    record.outcome = outcome.reason || "closed";
    record.profitLoss = outcome.profitLoss || 0;
    record.profitLossPercent = outcome.profitLossPercent || 0;

    await store.set(tradeId, JSON.stringify(record));

    console.log(`[INTEL BACKTEST] Trade closed: ${tradeId} | P/L: ${record.profitLoss} (${record.profitLossPercent}%)`);
    return { ok: true, record };
  } catch (e) {
    console.warn("[INTEL BACKTEST] Failed to close trade:", e.message);
    return { ok: false, error: e.message };
  }
}

/**
 * Analyze intel signal accuracy
 * Returns: which signals predict winning trades?
 * 
 * @param {string} accountKey - filter by account
 * @param {number} days - look back N days
 */
export async function analyzeIntelSignals(accountKey, days = 7) {
  try {
    const store = getStore(STORE_NAME);

    const trades = [];
    const now = new Date();

    // Iterate through recent dates
    for (let i = 0; i < days; i++) {
      const date = new Date(now);
      date.setDate(date.getDate() - i);
      const dateStr = date.toISOString().slice(0, 10);
      const indexKey = `index:${accountKey}:${dateStr}`;

      try {
        const index = await store.get(indexKey, { type: "json" });
        if (Array.isArray(index)) {
          for (const tradeId of index) {
            const data = await store.get(tradeId, { type: "json" });
            if (data) {
              const trade = typeof data === "string" ? JSON.parse(data) : data;
              if (trade.status === "closed") {
                trades.push(trade);
              }
            }
          }
        }
      } catch {}
    }

    // Analyze
    const analysis = {
      totalTrades: trades.length,
      winningTrades: trades.filter(t => t.profitLoss > 0).length,
      losingTrades: trades.filter(t => t.profitLoss < 0).length,
      winRate: trades.length > 0 ? ((trades.filter(t => t.profitLoss > 0).length / trades.length) * 100).toFixed(1) : 0,
      avgProfit: trades.length > 0 ? (trades.reduce((sum, t) => sum + t.profitLoss, 0) / trades.length).toFixed(2) : 0,
      signals: {}
    };

    // Analyze by signal type
    const signals = ["calendar", "news", "positioning", "retail"];
    for (const signal of signals) {
      const tradesWithSignal = trades.filter(t => {
        if (signal === "calendar") return t.intel.calendar.safe === false;
        if (signal === "news") return t.intel.news.riskLevel === "high";
        if (signal === "positioning") return t.intel.positioning.gold !== null;
        if (signal === "retail") return t.intel.retail.shouldFade === true;
      });

      if (tradesWithSignal.length > 0) {
        analysis.signals[signal] = {
          count: tradesWithSignal.length,
          wins: tradesWithSignal.filter(t => t.profitLoss > 0).length,
          winRate: ((tradesWithSignal.filter(t => t.profitLoss > 0).length / tradesWithSignal.length) * 100).toFixed(1),
          avgProfit: (tradesWithSignal.reduce((sum, t) => sum + t.profitLoss, 0) / tradesWithSignal.length).toFixed(2)
        };
      }
    }

    // Grade analysis
    const byGrade = {};
    for (const grade of ["A+", "A", "B+", "B", "C"]) {
      const tradesWithGrade = trades.filter(t => t.trade.grade === grade);
      if (tradesWithGrade.length > 0) {
        byGrade[grade] = {
          count: tradesWithGrade.length,
          winRate: ((tradesWithGrade.filter(t => t.profitLoss > 0).length / tradesWithGrade.length) * 100).toFixed(1),
          avgProfit: (tradesWithGrade.reduce((sum, t) => sum + t.profitLoss, 0) / tradesWithGrade.length).toFixed(2)
        };
      }
    }
    analysis.byGrade = byGrade;

    return { ok: true, analysis, tradesAnalyzed: trades.length, dateRange: `last ${days} days` };
  } catch (e) {
    console.warn("[INTEL BACKTEST] Analysis failed:", e.message);
    return { ok: false, error: e.message };
  }
}

/**
 * HTTP endpoint for analyzing intel signals
 */
export async function handleIntelAnalysis(req) {
  if (req.method !== "POST") return new Response("POST only", { status: 405 });
  try {
    const body = await req.json();
    const accountKey = body.accountKey || "all";
    const days = parseInt(body.days) || 7;

    const result = await analyzeIntelSignals(accountKey, days);
    return Response.json(result);
  } catch (e) {
    return Response.json({ ok: false, error: e.message }, { status: 500 });
  }
}
