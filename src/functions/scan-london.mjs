// Pre-London gold scan — fires 06:45 UTC = 1:45 AM CDT (1:45 AM CST in winter after you shift the cron).
// London opens ~2 AM CST; this lands the email just before the first liquidity injection.
// Runs the full committee + filter validation on the top setup, auto-places it on DEMO
// (no tap required). LIVE is never touched — no confirm link, no buttons.
// One email: board + committee dashboard + demo auto result.
// To go live on a setup, use the control panel or tap the confirm link in a weekend/reopen scan.
import { runScanValidatedAuto } from "./lib/_scan-core.mjs";

export const config = {
  schedule: "45 6 * * 1-5"  // Mon–Fri. ⏰ Winter (CST): change to "45 7 * * 1-5"
};

export default async (req) => {
  const baseUrl = new URL(req.url).origin;
  const res = await runScanValidatedAuto({ label: "Pre-London", baseUrl });
  return new Response(JSON.stringify(res), {
    status: res.ok ? 200 : 500,
    headers: { "Content-Type": "application/json" }
  });
};
