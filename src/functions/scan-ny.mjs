// Pre-NY-overlap gold scan — fires 11:45 UTC = 6:45 AM CDT.
// The London/NY overlap (7–10 AM CST) is the single best gold window; this email
// lands just before it so you walk in with the board ready.
// Runs the full committee + filter validation on the top setup, auto-places it on DEMO
// (no tap required). LIVE is never touched — no confirm link, no buttons.
// One email: board + committee dashboard + demo auto result.
import { runScanValidatedAuto } from "./lib/_scan-core.mjs";

export const config = {
  schedule: "45 11 * * 1-5"  // Mon–Fri. ⏰ Winter (CST): change to "45 12 * * 1-5"
};

export default async (req) => {
  const baseUrl = new URL(req.url).origin;
  const res = await runScanValidatedAuto({ label: "Pre-NY Overlap", baseUrl });
  return new Response(JSON.stringify(res), {
    status: res.ok ? 200 : 500,
    headers: { "Content-Type": "application/json" }
  });
};
