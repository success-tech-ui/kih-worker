// ============================================================
// KIH Deep TA — Sunday Reopen. Runs Sunday evening right after the
// forex/commodities reopen scan, so the committee has real-candle data
// for FX & metals as the new week's first liquidity comes in.
//
// Schedule: Sunday 22:05 UTC = 5:05 PM CST (just after the 5:00 reopen scan).
// ⏰ Winter (CST): change "5 22" → "5 23".
// NOTE: the first candles after reopen can be thin/gappy; the committee
// should treat the first hour cautiously.
// ============================================================
import deepAnalysis from "./deep-analysis.mjs";

export const config = { schedule: "50 22 * * 0" };

export default async () => {
  const res = await runDeepAnalysis({ classFilter: ["Forex", "Commodities"], doEmail: true });
  return new Response(JSON.stringify(res), {
    status: res.ok ? 200 : 500, headers: { "Content-Type": "application/json" }
  });
};
