// ============================================================
// KIH Weekend Crypto Scan — crypto trades 24/7, so this runs on
// Saturday and Sunday when forex/commodities are closed.
// Scans ONLY crypto from your saved watchlist (forex/gold would be
// stale Friday-close data on the weekend).
//
// Runs the full committee + filter validation, auto-places on DEMO,
// and includes LIVE confirm links in the email for your approval.
//
// Schedule: Sat + Sun at 13:00 UTC = 8:00 AM CST (a calm, liquid
// weekend window — US morning, after Asia/Europe are active).
// ⏰ Winter (CST): change "0 13" → "0 14".
// ============================================================
import { runScanValidatedWithLiveLink } from "./lib/_scan-core.mjs";

export const config = {
  schedule: "0 13 * * 6,0"  // Sat (6) + Sun (0), 13:00 UTC = 8:00 AM CST
};

export default async (req) => {
  const baseUrl = new URL(req.url).origin;
  const res = await runScanValidatedWithLiveLink({ classes: ["Crypto"], label: "Weekend Crypto", baseUrl });
  return new Response(JSON.stringify(res), {
    status: res.ok ? 200 : 500,
    headers: { "Content-Type": "application/json" }
  });
};
