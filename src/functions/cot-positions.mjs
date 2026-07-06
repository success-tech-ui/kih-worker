// COT Positions — HTTP handler
// GET /.netlify/functions/cot-positions
import { fetchCOT } from "./lib/_intel-aggregate.mjs";

export const handler = async (event, context) => {
  try {
    const data = await fetchCOT();
    return {
      statusCode: 200,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(data)
    };
  } catch (e) {
    console.error("[cot-positions] Error:", e);
    return {
      statusCode: 200,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ok: false,
        source: "CFTC/publicreporting",
        positions: {},
        gold: "unknown",
        currencies: "unknown",
        overallBias: "balanced",
        currencyBias: "balanced",
        shouldBoostHTF: false,
        error: e.message,
        lastUpdated: new Date().toISOString(),
        updateFrequency: "Weekly (Friday)"
      })
    };
  }
};
