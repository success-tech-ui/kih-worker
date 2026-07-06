// ============================================================
// index.mjs — Cloudflare Worker entry point for KIH Pro7.
//
// Replaces Netlify's automatic "one file = one function, routed by
// filename" behavior with an explicit router. Two responsibilities:
//
//   1. fetch(request, env, ctx)     — HTTP routing. Any request whose path
//      starts with /.netlify/functions/<name> is dispatched to the matching
//      function module's default export, UNCHANGED from the original
//      Netlify URL scheme (so public/index.html and the few server-side
//      self-fetch calls in read-draft-execute.mjs / _scan-core.mjs that
//      hit "${origin}/.netlify/functions/execute" keep working with zero
//      edits). Anything else falls through to static asset serving
//      (the public/ directory, via the Workers Assets binding).
//
//   2. scheduled(event, env, ctx)   — cron dispatch. Netlify picked the
//      right scheduled function automatically from each file's
//      `export const config = { schedule }`; Workers cron triggers are
//      declared once, account-wide, in wrangler.toml, and every trigger
//      calls the SAME scheduled() handler with event.cron telling you
//      which one fired. SCHEDULE_ROUTES below maps each cron string back
//      to the function that used to own it.
//
// Both handlers call setEnv(env) FIRST, before anything else runs, so that
// every lazy ENV.* / CFG.* read throughout the codebase sees real bindings
// instead of stale isolate-startup-time values. See src/shims/env.mjs.
// ============================================================

import { setEnv } from "./shims/env.mjs";

import fn_accounts_list from "./functions/accounts-list.mjs";
import fn_audit_log from "./functions/audit-log.mjs";
import fn_auto_journal from "./functions/auto-journal.mjs";
import fn_backtest from "./functions/backtest.mjs";
import fn_bias_watch from "./functions/bias-watch.mjs";
import fn_circuit_breaker from "./functions/circuit-breaker.mjs";
import fn_confirm_trade from "./functions/confirm-trade.mjs";
import fn_confluence from "./functions/confluence.mjs";
// fn_cot_positions: DISABLED - still uses Netlify `export const handler` signature, not yet ported to Workers `export default async (req)`
// import fn_cot_positions from "./functions/cot-positions.mjs";
import fn_deep_analysis from "./functions/deep-analysis.mjs";
import fn_deep_sunday_reopen from "./functions/deep-sunday-reopen.mjs";
import fn_deep_weekend_crypto from "./functions/deep-weekend-crypto.mjs";
import fn_diag_route from "./functions/diag-route.mjs";
// fn_economic_calendar: DISABLED - still uses Netlify `export const handler` signature, not yet ported to Workers `export default async (req)`
// import fn_economic_calendar from "./functions/economic-calendar.mjs";
import fn_exec_sunday_reopen from "./functions/exec-sunday-reopen.mjs";
import fn_exec_weekend_crypto from "./functions/exec-weekend-crypto.mjs";
import fn_execute from "./functions/execute.mjs";
import fn_export_excel from "./functions/export-excel.mjs";
import fn_generate_weekly_report from "./functions/generate-weekly-report.mjs";
// fn_intel_summary: DISABLED - still uses Netlify `export const handler` signature, not yet ported to Workers `export default async (req)`
// import fn_intel_summary from "./functions/intel-summary.mjs";
import fn_intraday_watch from "./functions/intraday-watch.mjs";
import fn_list_real_accounts from "./functions/list-real-accounts.mjs";
import fn_monitor_positions from "./functions/monitor-positions.mjs";
import fn_monte_carlo_validate from "./functions/monte-carlo-validate.mjs";
import fn_monthly_journal from "./functions/monthly-journal.mjs";
// fn_news_gate: DISABLED - still uses Netlify `export const handler` signature, not yet ported to Workers `export default async (req)`
// import fn_news_gate from "./functions/news-gate.mjs";
import fn_positions from "./functions/positions.mjs";
import fn_read_draft_execute from "./functions/read-draft-execute.mjs";
// fn_retail_sentiment: DISABLED - still uses Netlify `export const handler` signature, not yet ported to Workers `export default async (req)`
// import fn_retail_sentiment from "./functions/retail-sentiment.mjs";
import fn_scan_crypto_weekend from "./functions/scan-crypto-weekend.mjs";
import fn_scan_london from "./functions/scan-london.mjs";
import fn_scan_now from "./functions/scan-now.mjs";
import fn_scan_ny from "./functions/scan-ny.mjs";
import fn_scan_sunday_reopen from "./functions/scan-sunday-reopen.mjs";
import fn_send_report from "./functions/send-report.mjs";
import fn_settings from "./functions/settings.mjs";
import fn_test_accounts from "./functions/test-accounts.mjs";
import fn_test_closed from "./functions/test-closed.mjs";
import fn_test_place from "./functions/test-place.mjs";
import fn_test_positions from "./functions/test-positions.mjs";
import fn_test_symbols from "./functions/test-symbols.mjs";
import fn_test_tradelocker from "./functions/test-tradelocker.mjs";
import fn_watchlist from "./functions/watchlist.mjs";
import fn_weekly_journal from "./functions/weekly-journal.mjs";
import fn_zone_watch from "./functions/zone-watch.mjs";
import fn_zones from "./functions/zones.mjs";

// ---- HTTP routes: /.netlify/functions/<name> -> handler ----
const ROUTES = {
  "accounts-list": fn_accounts_list,
  "audit-log": fn_audit_log,
  "auto-journal": fn_auto_journal,
  "backtest": fn_backtest,
  "bias-watch": fn_bias_watch,
  "circuit-breaker": fn_circuit_breaker,
  "confirm-trade": fn_confirm_trade,
  "confluence": fn_confluence,
  // "cot-positions": fn_cot_positions, // DISABLED - unported Netlify handler
  "deep-analysis": fn_deep_analysis,
  "deep-sunday-reopen": fn_deep_sunday_reopen,
  "deep-weekend-crypto": fn_deep_weekend_crypto,
  "diag-route": fn_diag_route,
  // "economic-calendar": fn_economic_calendar, // DISABLED - unported Netlify handler
  "exec-sunday-reopen": fn_exec_sunday_reopen,
  "exec-weekend-crypto": fn_exec_weekend_crypto,
  "execute": fn_execute,
  "export-excel": fn_export_excel,
  "generate-weekly-report": fn_generate_weekly_report,
  // "intel-summary": fn_intel_summary, // DISABLED - unported Netlify handler
  "intraday-watch": fn_intraday_watch,
  "list-real-accounts": fn_list_real_accounts,
  "monitor-positions": fn_monitor_positions,
  "monte-carlo-validate": fn_monte_carlo_validate,
  "monthly-journal": fn_monthly_journal,
  // "news-gate": fn_news_gate, // DISABLED - unported Netlify handler
  "positions": fn_positions,
  "read-draft-execute": fn_read_draft_execute,
  // "retail-sentiment": fn_retail_sentiment, // DISABLED - unported Netlify handler
  "scan-crypto-weekend": fn_scan_crypto_weekend,
  "scan-london": fn_scan_london,
  "scan-now": fn_scan_now,
  "scan-ny": fn_scan_ny,
  "scan-sunday-reopen": fn_scan_sunday_reopen,
  "send-report": fn_send_report,
  "settings": fn_settings,
  "test-accounts": fn_test_accounts,
  "test-closed": fn_test_closed,
  "test-place": fn_test_place,
  "test-positions": fn_test_positions,
  "test-symbols": fn_test_symbols,
  "test-tradelocker": fn_test_tradelocker,
  "watchlist": fn_watchlist,
  "weekly-journal": fn_weekly_journal,
  "zone-watch": fn_zone_watch,
  "zones": fn_zones,
};

// ---- Cron routes: exact cron string -> handler (see wrangler.toml [triggers]) ----
const SCHEDULE_ROUTES = {
  "0 23 * * *": fn_auto_journal,
  "50 22 * * 0": fn_deep_sunday_reopen,
  "5 13 * * 6,0": fn_deep_weekend_crypto,
  "30 23 * * 0": fn_exec_sunday_reopen,
  "0 14 * * 6,0": fn_exec_weekend_crypto,
  "0 17 * * 5": fn_generate_weekly_report,
  "0 12-21 * * 1-5": fn_intraday_watch,
  "*/5 * * * *": fn_monitor_positions,
  "0 18 * * 5": fn_monte_carlo_validate,
  "30 22 * * 5": fn_monthly_journal,
  "30 13 * * 1-5": fn_read_draft_execute,
  "0 13 * * 6,0": fn_scan_crypto_weekend,
  "45 6 * * 1-5": fn_scan_london,
  "45 11 * * 1-5": fn_scan_ny,
  "45 22 * * 0": fn_scan_sunday_reopen,
  "0 22 * * 5": fn_weekly_journal,
  "*/10 12-22 * * 1-5": fn_zone_watch,
};

export default {
  async fetch(request, env, ctx) {
    setEnv(env);

    const url = new URL(request.url);
    const prefix = "/.netlify/functions/";

    if (url.pathname.startsWith(prefix)) {
      const name = url.pathname.slice(prefix.length).split("/")[0];
      const handler = ROUTES[name];
      if (!handler) {
        return new Response(JSON.stringify({ ok: false, error: `Unknown function: ${name}` }), {
          status: 404,
          headers: { "Content-Type": "application/json" },
        });
      }
      try {
        return await handler(request, ctx);
      } catch (err) {
        console.error(`[index] Handler "${name}" threw:`, err);
        return new Response(JSON.stringify({ ok: false, error: err.message || String(err) }), {
          status: 500,
          headers: { "Content-Type": "application/json" },
        });
      }
    }

    // Not an API route — serve the control panel's static assets.
    return env.ASSETS.fetch(request);
  },

  async scheduled(event, env, ctx) {
    setEnv(env);

    const handler = SCHEDULE_ROUTES[event.cron];
    if (!handler) {
      console.error(`[index] No handler registered for cron "${event.cron}" — check wrangler.toml vs SCHEDULE_ROUTES.`);
      return;
    }

    // Scheduled invocations never carried real query params under Netlify
    // either — build an inert Request so every handler's `new URL(req.url)`
    // / `url.searchParams.get(...)` calls behave exactly as they did for a
    // Netlify scheduled function (all optional params default to unset).
    const syntheticRequest = new Request("https://kih-worker.internal/scheduled");

    try {
      const result = await handler(syntheticRequest, ctx);
      // Some handlers (e.g. those wrapping runExecutor) may want more time
      // than the response takes to build — extend via waitUntil if they
      // return a promise-shaped tail, otherwise this is a no-op.
      if (result && typeof result.then === "function") ctx.waitUntil(result);
    } catch (err) {
      console.error(`[index] Scheduled handler for cron "${event.cron}" threw:`, err);
    }
  },
};
