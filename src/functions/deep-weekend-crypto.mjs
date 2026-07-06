// ============================================================
// KIH Deep TA — Weekend Crypto. Runs Sat + Sun mornings, right after
// the weekend crypto scan, so the committee has real-candle data for
// the 24/7 crypto market. Crypto only (forex/gold closed on weekends).
//
// Schedule: Sat + Sun 13:05 UTC = 8:05 AM CST (just after the 8:00 scan).
// ⏰ Winter (CST): change "5 13" → "5 14".
// ============================================================
import deepAnalysis from "./deep-analysis.mjs";

export const config = { schedule: "5 13 * * 6,0" };

export default async () => {
  const res = await runDeepAnalysis({ classFilter: ["Crypto"], doEmail: true });
  return new Response(JSON.stringify(res), {
    status: res.ok ? 200 : 500, headers: { "Content-Type": "application/json" }
  });
};
