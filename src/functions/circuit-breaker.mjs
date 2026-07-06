import { getStore } from "../shims/blobs-kv-shim.mjs";

import { ENV } from "../shims/env.mjs";
// ============================================================
// KIH Circuit Breaker
// Fix #2: Automated halt for live trading — no manual action needed.
//
// How it works:
//   1. After every trade close (and every scan), call checkCircuitBreaker().
//   2. If a stop condition fires, it writes CIRCUIT_BREAKER_ACTIVE=true to
//      Netlify Blobs AND calls the Netlify API to update the site's env var
//      LIVE_TRADING_CONFIRMED=no (takes effect within seconds, no redeploy).
//   3. Every execute path calls isCircuitOpen() BEFORE placing. If open → halt.
//   4. Sends you an email with exactly what triggered it and how to reset.
//
// Stop conditions (all configurable via env vars):
//   CB_MAX_CONSEC_LOSSES     — halt after N consecutive losses (default 3)
//   CB_MAX_DAILY_DRAWDOWN_PCT — halt if down this % from day open (default 5)
//   CB_MAX_DAILY_LOSSES      — halt after N total losses today (default 5)
//   CB_HALT_ON_API_STORM     — halt if ≥N consecutive data failures (default 5)
//
// Reset:
//   Set LIVE_TRADING_CONFIRMED=yes in Netlify env vars and redeploy,
//   OR call /.netlify/functions/circuit-breaker?action=reset&token=RESET_TOKEN.
//   RESET_TOKEN must equal env var CB_RESET_TOKEN (set something strong).
//
// Env vars needed for Netlify API integration:
//   NETLIFY_API_TOKEN   — personal access token from app.netlify.com/user/applications
//   NETLIFY_SITE_ID     — your site ID (from Netlify dashboard → Site settings → General)
//   CB_RESET_TOKEN      — a secret string you choose for the reset endpoint
// ============================================================

const STORE_NAME = "kih-trades";
const CB_KEY = "circuit-breaker";

async function blobStore() {
  return getStore(STORE_NAME);
}

function num(key, dflt) {
  const v = ENV[key];
  return v != null && v !== "" ? parseFloat(v) : dflt;
}

export const CB_CONFIG = {
  maxConsecLosses:    Math.round(num("CB_MAX_CONSEC_LOSSES", 3)),
  maxDailyDrawdownPct: num("CB_MAX_DAILY_DRAWDOWN_PCT", 5),
  maxDailyLosses:     Math.round(num("CB_MAX_DAILY_LOSSES", 5)),
  haltOnApiStorm:     Math.round(num("CB_HALT_ON_API_STORM", 5)),
};

// ---- Read current breaker state from blob store ----
export async function getBreakerState() {
  try {
    const store = await blobStore();
    const state = await store.get(CB_KEY, { type: "json" });
    return state || { active: false, reason: null, triggeredAt: null, tripCount: 0 };
  } catch {
    return { active: false, reason: null, triggeredAt: null, tripCount: 0 };
  }
}

// ---- Fast path: is the breaker currently open? ----
// Call this at the top of every execute path.
export async function isCircuitOpen() {
  const state = await getBreakerState();
  return state.active === true;
}

// ---- Trip the circuit breaker ----
// Exported so _exec-guardrails._tripCB() can call it directly (hard halts).
export async function tripBreaker(reason) {
  const state = await getBreakerState();
  const newState = {
    active: true,
    reason,
    triggeredAt: new Date().toISOString(),
    tripCount: (state.tripCount || 0) + 1,
    resetKey: null,
  };

  // 1. Write to blob store first (instant, always works)
  try {
    const store = await blobStore();
    await store.setJSON(CB_KEY, newState);
  } catch (e) {
    console.error("[circuit-breaker] Could not write breaker state to blob:", e.message);
  }

  // 2. (Netlify-only, now a no-op) — the original code called the Netlify
  // API to flip a site env var (LIVE_TRADING_CONFIRMED=no) as a secondary,
  // "no redeploy needed" kill switch. Cloudflare's Workers API has no
  // equivalent "update one env var live" endpoint — env vars/secrets are
  // set via `wrangler secret put` or the dashboard and require a new
  // deployment to take effect, so this can't be replicated the same way.
  // KV (via isCircuitOpen()) is already the PRIMARY gate every execute path
  // checks before placing a trade, so the breaker still halts trading
  // correctly with this step removed — it just no longer also mutates a
  // dashboard-visible env var as a backup signal.
  const netlifyUpdated = false;

  // 3. Send alert email
  try {
    const { sendEmail } = await import("./_notify.mjs");
    const html = `
    <div style="max-width:600px;margin:0 auto;font-family:Arial,sans-serif;background:#09090f;color:#f1f5f9;padding:28px;border-radius:14px">
      <div style="background:#7f1d1d;border:2px solid #f87171;border-radius:10px;padding:20px;text-align:center;margin-bottom:20px">
        <div style="font-size:28px;font-weight:800;color:#fca5a5">🚨 CIRCUIT BREAKER TRIPPED</div>
        <div style="font-size:14px;color:#fca5a5;margin-top:6px">Live trading has been automatically halted</div>
      </div>
      <table style="width:100%;border-collapse:collapse;font-family:monospace;font-size:13px;margin-bottom:16px">
        <tr><td style="padding:6px 0;color:#566070;width:140px">Triggered at</td><td style="color:#f1f5f9">${newState.triggeredAt} UTC</td></tr>
        <tr><td style="padding:6px 0;color:#566070">Reason</td><td style="color:#fca5a5;font-weight:700">${reason}</td></tr>
        <tr><td style="padding:6px 0;color:#566070">Trip count</td><td style="color:#f1f5f9">#${newState.tripCount}</td></tr>
        <tr><td style="padding:6px 0;color:#566070">Netlify env</td><td style="color:${netlifyUpdated ? "#34d399" : "#fbbf24"}">${netlifyUpdated ? "✅ LIVE_TRADING_CONFIRMED set to no" : "⚠️ Netlify API call failed — set manually"}</td></tr>
      </table>
      <div style="background:#1a1a2e;border:1px solid #2a2a42;border-radius:8px;padding:14px;margin-bottom:14px">
        <div style="font-size:12px;font-weight:700;color:#fbbf24;margin-bottom:8px">HOW TO RESET</div>
        <ol style="font-size:13px;color:#b0bdcc;margin:0;padding-left:18px;line-height:2">
          <li>Review the trades that triggered this alert.</li>
          <li>Confirm the market condition is suitable to resume.</li>
          <li>In Netlify dashboard: set <code style="background:#2a2a42;padding:1px 5px;border-radius:3px">LIVE_TRADING_CONFIRMED=yes</code> and redeploy.</li>
          <li>OR call the reset endpoint (see documentation).</li>
        </ol>
      </div>
      <div style="font-size:11px;color:#566070;text-align:center">Demo account trading continues unaffected · Live accounts are fully halted · KIH Pro7</div>
    </div>`;
    await sendEmail("🚨 KIH Circuit Breaker Tripped — Live Trading Halted", html);
  } catch (e) {
    console.error("[circuit-breaker] Alert email failed:", e.message);
  }

  console.warn(`[circuit-breaker] TRIPPED: ${reason} (trip #${newState.tripCount})`);
  return newState;
}

// ---- Reset the circuit breaker ----
export async function resetBreaker() {
  const store = await blobStore();
  const current = await getBreakerState();
  const newState = { ...current, active: false, reason: null, resetAt: new Date().toISOString() };
  await store.setJSON(CB_KEY, newState);

  // (Netlify-only, now a no-op — see the matching note in tripBreaker()
  // above.) KV is the source of truth for the breaker state; resetting it
  // here is what actually re-opens the gate.
  return newState;
}

// ============================================================
// MAIN CHECK — call this after every trade and every scan
// Evaluates today's journal entries against all stop conditions.
// ============================================================
export async function checkCircuitBreaker(opts = {}) {
  // If already open, don't re-evaluate (manual reset required)
  const current = await getBreakerState();
  if (current.active) return current;

  // API error storm check (passed in from caller)
  if (opts.apiFailures != null && opts.apiFailures >= CB_CONFIG.haltOnApiStorm) {
    return tripBreaker(`API error storm: ${opts.apiFailures} consecutive data failures`);
  }

  // Load today's trade journal
  let todayTrades = [];
  try {
    const store = await blobStore();
    const journal = await store.get("trade-journal", { type: "json" }) || [];
    const today = new Date().toISOString().slice(0, 10);
    todayTrades = journal.filter(t => t.date === today || (t.closedAt || "").startsWith(today));
  } catch { return current; }

  if (!todayTrades.length) return current; // no trades today, all clear

  const closedToday = todayTrades.filter(t => t.status === "closed" && t.pnl !== undefined);

  // Check 1: Consecutive losses
  let consecLosses = 0;
  for (let i = closedToday.length - 1; i >= 0; i--) {
    if (closedToday[i].pnl < 0) consecLosses++;
    else break;
  }
  if (consecLosses >= CB_CONFIG.maxConsecLosses) {
    return tripBreaker(`${consecLosses} consecutive losses today (limit: ${CB_CONFIG.maxConsecLosses})`);
  }

  // Check 2: Total daily losses
  const dailyLossCount = closedToday.filter(t => t.pnl < 0).length;
  if (dailyLossCount >= CB_CONFIG.maxDailyLosses) {
    return tripBreaker(`${dailyLossCount} total losses today (limit: ${CB_CONFIG.maxDailyLosses})`);
  }

  // Check 3: Daily drawdown %
  if (CB_CONFIG.maxDailyDrawdownPct > 0) {
    const openBalance = opts.openBalance;
    const currentBalance = opts.currentBalance;
    if (openBalance && currentBalance && openBalance > 0) {
      const ddPct = ((openBalance - currentBalance) / openBalance) * 100;
      if (ddPct >= CB_CONFIG.maxDailyDrawdownPct) {
        return tripBreaker(`Daily drawdown ${ddPct.toFixed(2)}% exceeds limit of ${CB_CONFIG.maxDailyDrawdownPct}%`);
      }
    }
  }

  return current; // all clear
}

// ============================================================
// Netlify function handler — for the reset endpoint
// Deploy as netlify/functions/circuit-breaker.mjs
// GET  ?action=status               → current state
// POST ?action=reset&token=SECRET   → reset if token matches
// ============================================================
export default async (req) => {
  const url = new URL(req.url);
  const action = url.searchParams.get("action") || "status";

  if (action === "status") {
    const state = await getBreakerState();
    return new Response(JSON.stringify({ ok: true, ...state }), {
      headers: { "Content-Type": "application/json" }
    });
  }

  if (action === "reset") {
    const token = url.searchParams.get("token");
    const expectedToken = ENV.CB_RESET_TOKEN;
    if (!expectedToken || token !== expectedToken) {
      return new Response(JSON.stringify({ ok: false, error: "invalid token" }), {
        status: 403, headers: { "Content-Type": "application/json" }
      });
    }
    const state = await resetBreaker();
    return new Response(JSON.stringify({ ok: true, reset: true, ...state }), {
      headers: { "Content-Type": "application/json" }
    });
  }

  return new Response(JSON.stringify({ ok: false, error: "unknown action" }), {
    status: 400, headers: { "Content-Type": "application/json" }
  });
};
