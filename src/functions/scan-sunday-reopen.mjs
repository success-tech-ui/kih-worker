// ============================================================
// KIH Sunday Reopen Scan — forex & commodities (gold etc.) reopen
// Sunday ~5:00 PM CST when Sydney/Asia opens the new trading week.
// This scan fires right at the reopen so you have the board for the
// first liquidity of the week. Scans Forex + Commodities only
// (crypto has its own weekend scan).
//
// Runs the full committee + filter validation, auto-places on DEMO,
// and includes LIVE confirm links in the email for your approval.
//
// Schedule: Sunday 22:00 UTC = 5:00 PM CST (summer).
// ⏰ Winter (CST): change "0 22" → "0 23" (23:00 UTC = 5 PM CST).
// NOTE: the very first candles after reopen can be thin/gappy — the
// committee should treat the first hour cautiously (Sunday gaps).
// ============================================================
import { runScanValidatedWithLiveLink } from "./lib/_scan-core.mjs";

export const config = {
  schedule: "45 22 * * 0"  // Sunday, 22:45 UTC = 5:45 PM CST — 45 min AFTER the 5:00 reopen so the first thin/gappy candles settle. ⏰ Winter (CST): "45 23 * * 0"
};

export default async (req) => {
  const baseUrl = new URL(req.url).origin;
  const res = await runScanValidatedWithLiveLink({ classes: ["Forex", "Commodities"], label: "Sunday Reopen (FX/Metals)", baseUrl });
  return new Response(JSON.stringify(res), {
    status: res.ok ? 200 : 500,
    headers: { "Content-Type": "application/json" }
  });
};
