// Economic Calendar — HTTP handler
// GET /.netlify/functions/economic-calendar
import { fetchCalendar } from "./lib/_intel-aggregate.mjs";

export const handler = async (event, context) => {
  try {
    const data = await fetchCalendar();
    return {
      statusCode: 200,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(data)
    };
  } catch (e) {
    console.error("[economic-calendar] Error:", e);
    return {
      statusCode: 200,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ok: false,
        source: "ForexFactory",
        blocked: false,
        warning: false,
        minutesToImpact: null,
        nextHighImpact: "Calendar unavailable",
        eventCount: 0,
        error: e.message,
        lastUpdated: new Date().toISOString()
      })
    };
  }
};
