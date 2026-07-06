// Intel Summary — HTTP handler
// Calls the real _intel-aggregate.mjs library for live data.
// GET /.netlify/functions/intel-summary

import { aggregateIntel } from "./lib/_intel-aggregate.mjs";

export const handler = async (event, context) => {
  try {
    const intel = await aggregateIntel();
    return {
      statusCode: 200,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(intel)
    };
  } catch (e) {
    console.error("[intel-summary] Error:", e);
    return {
      statusCode: 200,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ok: false,
        source: "KIH-Intel-Hub",
        timestamp: new Date().toISOString(),
        executionGate: { allow: true, blocked: {}, blockReason: "Intel unavailable" },
        marketStatus: {
          calendar: { safe: true, nextHighImpact: "Unavailable", minutesToImpact: null },
          news: { sentiment: "neutral", riskLevel: "low", headlineCount: 0 },
          positioning: { gold: "unknown", currencies: "unknown" },
          retail: { mostExtreme: "N/A", extremity: 0 }
        },
        briefing: ["⚠️ Intel system error — manual review recommended"],
        warnings: ["⚠️ Market intel unavailable — proceed manually or wait"],
        error: e.message
      })
    };
  }
};
