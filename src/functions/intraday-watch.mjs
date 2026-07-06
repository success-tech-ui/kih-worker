// Intraday WATCH — re-scans through the day and emails you ONLY when a setup
// meets your grade threshold (INTRADAY_MIN_GRADE, default "A"). This is the
// "I can't sit at the desk all day, ping me when something good appears" tool.
//
// Default schedule below runs at the top of each hour, 12:00–21:00 UTC, Mon–Fri
// (~7 AM–4 PM CST in summer) — the active London+NY span. Adjust the cron to the
// exact market times you care about. Winter (CST): shift the hours +1.
//
// It is QUIET by default: no email when nothing qualifies, so your inbox only
// lights up when there's a real A/A+ (or your chosen grade) to look at. To get a
// heartbeat email even when quiet, set INTRADAY_QUIET=no.
//
// When something DOES qualify, it runs the full committee + filter validation
// and emails 3 confirm links (DEMO · LIVE · LIVE_2) — this is the ONE scan you
// approve by tapping the link. Every other scan auto-executes on demo with no
// confirm step.
import { runIntradayScanWithValidation } from "./lib/_scan-core.mjs";
import { loadSettings } from "./settings.mjs";

export const config = {
  schedule: "0 12-21 * * 1-5"   // hourly, 12–21 UTC, Mon–Fri. ⏰ Winter: "0 13-22 * * 1-5"
};

export default async (req) => {
  // Respect the panel toggle — default ON if setting has never been saved
  const settings = await loadSettings();
  const enabled = settings.intradayWatchEnabled !== false; // undefined = on, false = off
  if (!enabled) {
    console.log("[intraday-watch] Skipped — disabled from control panel");
    return new Response(JSON.stringify({ ok: true, skipped: true, reason: "intraday watch disabled from panel" }), {
      status: 200,
      headers: { "Content-Type": "application/json" }
    });
  }

  const baseUrl = new URL(req.url).origin;
  const res = await runIntradayScanWithValidation({ baseUrl });
  return new Response(JSON.stringify(res), {
    status: res.ok ? 200 : 500,
    headers: { "Content-Type": "application/json" }
  });
};
