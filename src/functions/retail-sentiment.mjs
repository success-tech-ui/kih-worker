// Retail Sentiment — HTTP handler
// GET /.netlify/functions/retail-sentiment
import { fetchRetailSentiment } from "./lib/_intel-aggregate.mjs";

export const handler = async (event, context) => {
  try {
    const data = await fetchRetailSentiment();
    return {
      statusCode: 200,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(data)
    };
  } catch (e) {
    console.error("[retail-sentiment] Error:", e);
    return {
      statusCode: 200,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ok: false,
        source: "OANDA/estimated",
        sentiments: [],
        mostExtreme: null,
        overallRetailBias: "normal",
        shouldFadeRetail: false,
        shouldFade: false,
        error: e.message,
        lastUpdated: new Date().toISOString()
      })
    };
  }
};
