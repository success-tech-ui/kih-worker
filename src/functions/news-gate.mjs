// News Gate — HTTP handler
// GET /.netlify/functions/news-gate
import { fetchNews } from "./lib/_intel-aggregate.mjs";

export const handler = async (event, context) => {
  try {
    const data = await fetchNews();
    return {
      statusCode: 200,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(data)
    };
  } catch (e) {
    console.error("[news-gate] Error:", e);
    return {
      statusCode: 200,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ok: false,
        source: "Finnhub",
        sentiment: "neutral",
        riskLevel: "low",
        headlines: [],
        positiveCount: 0,
        negativeCount: 0,
        totalAnalyzed: 0,
        error: e.message,
        lastUpdated: new Date().toISOString()
      })
    };
  }
};
