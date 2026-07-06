// ============================================================
// KIH Confirm Trade — the one-tap/confirm endpoint.
// Hit by the link in a confirm-* message (GET ?key=...), or by a
// reply-webhook. Places the pending setup, then clears it.
//
// Guardrails are re-checked here too — a setup that became invalid
// between prompt and confirmation is rejected, not placed.
// ============================================================
import { GUARDRAILS, checkGuardrails, recordTradeMeta, checkHardHalts } from "./lib/_exec-guardrails.mjs";
import { isCircuitOpen } from "./circuit-breaker.mjs";
import { executeTrade, getAccountBalance } from "./lib/_tradelocker.mjs";
import { sendEmail, fmtFillEmail } from "./lib/_notify.mjs";
import { analyzeSymbol } from "./lib/_ta.mjs";
import { scoreConfluence } from "./lib/_confluence.mjs";
import { runFilters } from "./lib/_filters.mjs";
import { getMacro } from "./lib/_scan-core.mjs";
import { fetchCOT } from "./lib/_intel-aggregate.mjs";
import { buildBalanceCtx } from "./lib/_balance-state.mjs";
import { getAccountConfig } from "./lib/_accounts.mjs";

import { getStore } from "../shims/blobs-kv-shim.mjs";
import { ENV } from "../shims/env.mjs";
function inferClass(symbol) {
  const s = String(symbol || "").toUpperCase();
  if (s === "XAU/USD" || s === "XAG/USD" || s === "WTI/USD") return "Commodities";
  if (/USD$/.test(s) && /^(BTC|ETH|SOL|XRP|ADA|DOGE|AVAX|LINK|DOT|MATIC|LTC)/.test(s)) return "Crypto";
  if (/^[A-Z]{3}\/[A-Z]{3}$/.test(s)) return "Forex";
  if (/^(QQQ|SPY|DIA|IWM)$/.test(s)) return "Indices";
  if (/^(GLD|SLV|USO|XLE|XLF)$/.test(s)) return "ETFs";
  return "Stocks";
}

// Same live trade-quality gate used in execute.mjs. Confirm-tap is the path
// most likely to have a real time gap between "setup scanned" and "money
// placed" (a human has to see the email and tap it), so re-checking against
// CURRENT data here — not whatever was true when the confirm email was
// sent — is the whole point. Fails closed on any error.
async function checkLiveTradeQuality(setup) {
  try {
    const analysis = await analyzeSymbol(setup.symbol, {});
    analysis.cls = analysis.cls || inferClass(setup.symbol);
    const confluence = scoreConfluence(analysis);
    const biasMatch = !confluence?.bias || confluence.bias.toLowerCase() === String(setup.direction).toLowerCase();
    // Fetch macro (DXY/yield) and COT (commercial/"big bank" positioning)
    // fresh at confirm-time — same non-fatal-on-failure pattern as scan-core's
    // validateAllSetups, so a feed outage degrades those two filters to
    // "skipped" instead of blocking the re-check entirely.
    const [macro, cot] = await Promise.all([
      getMacro().catch(() => null),
      fetchCOT().catch(() => null),
    ]);
    const verdict = await runFilters(confluence, {
      taVerified: setup.taVerified || false,
      trendGateApplied: setup.trendGateApplied || false,
      macro,
      cot
    });
    return {
      accepted: verdict.accepted && biasMatch,
      summary: biasMatch ? verdict.summary : `🚫 REJECTED — live re-check shows ${confluence?.bias} bias, confirm was for ${setup.direction} (stale signal)`,
      dashboard: verdict.dashboard
    };
  } catch (e) {
    return { accepted: false, error: e.message, summary: `🚫 REJECTED — live trade-quality re-check failed (${e.message})` };
  }
}

const STORE = "kih-trades";
function today() { return new Date().toISOString().slice(0, 10); }

async function blobStore() {
  return getStore(STORE);
}

function page(title, msg, color) {
  return new Response(
    `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">
     <div style="font-family:Arial;background:#09090f;color:#f1f5f9;min-height:100vh;display:grid;place-items:center;margin:0">
       <div style="text-align:center;padding:30px;max-width:420px">
         <div style="font-size:42px">${color === "green" ? "✓" : color === "red" ? "✕" : "•"}</div>
         <h2 style="color:${color === "green" ? "#34d399" : color === "red" ? "#f87171" : "#fbbf24"}">${title}</h2>
         <p style="color:#b0bdcc">${msg}</p>
       </div>
     </div>`,
    { headers: { "Content-Type": "text/html; charset=utf-8" } }
  );
}

// Confirmation screen shown when link is first tapped (GET).
// User sees full setup details and must tap Place before anything hits the broker.
function confirmPage(setup, key, liveVerdict) {
  const isLive = String(setup.accountKey || "").toUpperCase().includes("LIVE");
  const acctLabel = setup.accountKey || "DEMO";
  const warningBanner = !liveVerdict.accepted
    ? `<div style="background:#7f1d1d;border:1px solid #f87171;border-radius:8px;padding:12px 16px;margin-bottom:18px;font-size:13px;color:#fca5a5">
        ⚠️ Live re-check flagged this setup: ${liveVerdict.summary}<br>
        <span style="font-size:11px;color:#f87171">You can still place — but review carefully.</span>
       </div>`
    : "";
  const liveBanner = isLive
    ? `<div style="background:#7f1d1d;border:2px solid #ef4444;border-radius:8px;padding:12px 16px;margin-bottom:18px;font-weight:700;font-size:14px;color:#fff">
        🔴 LIVE ACCOUNT — this places REAL money on ${acctLabel}
       </div>`
    : `<div style="background:#064e3b;border:1px solid #34d399;border-radius:8px;padding:10px 16px;margin-bottom:18px;font-size:13px;color:#6ee7b7">
        🟢 DEMO account — ${acctLabel}
       </div>`;

  const rows = [
    ["Symbol",      `${setup.symbol} ${setup.direction}`],
    ["Grade",       setup.grade],
    ["Entry",       setup.entry],
    ["Stop Loss",   setup.stopLoss],
    ["Take Profit", setup.takeProfit],
    ["Risk %",      `${setup.riskPct ?? 1}%`],
  ].map(([k,v]) =>
    `<tr><td style="color:#7c8fa3;padding:6px 0;font-size:13px">${k}</td><td style="text-align:right;font-weight:700;font-size:13px">${v ?? "—"}</td></tr>`
  ).join("");

  return new Response(
    `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
    <body style="font-family:Arial;background:#09090f;color:#f1f5f9;min-height:100vh;display:grid;place-items:center;margin:0;padding:20px;box-sizing:border-box">
      <div style="max-width:420px;width:100%">
        <div style="color:#fbbf24;font-weight:700;letter-spacing:2px;font-size:11px;margin-bottom:6px">KINGDOM IMPACT HOLDINGS</div>
        <h2 style="color:#f1f5f9;margin:0 0 18px;font-size:1.3rem">Confirm Trade</h2>
        ${liveBanner}
        ${warningBanner}
        <table style="width:100%;border-collapse:collapse;margin-bottom:24px">${rows}</table>
        <form method="POST" action="/.netlify/functions/confirm-trade?key=${encodeURIComponent(key)}&action=place" onsubmit="this.querySelector('button').disabled=true;this.querySelector('button').textContent='Placing…';">
          <button type="submit" style="width:100%;padding:16px;background:${isLive ? "#dc2626" : "#059669"};border:none;border-radius:10px;color:#fff;font-size:1rem;font-weight:700;cursor:pointer;letter-spacing:.5px">
            ${isLive ? "🔴 PLACE ON LIVE" : "🟢 PLACE ON DEMO"}
          </button>
        </form>
        <p style="text-align:center;margin-top:14px;font-size:12px;color:#566070">
          This link can be tapped again to place another order on the same setup.
        </p>
      </div>
    </body></html>`,
    { headers: { "Content-Type": "text/html; charset=utf-8" } }
  );
}

export default async (req) => {
  const url = new URL(req.url);
  const key = url.searchParams.get("key");
  if (!key) return page("Missing key", "No trade key provided.", "red");

  const isPlaceAction = req.method === "POST" && url.searchParams.get("action") === "place";

  try {
    const store = await blobStore();
    let setup;
    try { setup = await store.get(`pending:${key}`, { type: "json" }); } catch { setup = null; }
    if (!setup) return page("Not found or expired", "This trade link has expired or been cleared from the system.", "amber");

    // ── GET: show the confirmation screen ──────────────────────────────────
    // Run the live re-check so the confirm screen can surface any warnings,
    // but never auto-reject here — that's the user's call after reviewing.
    if (!isPlaceAction) {
      const liveVerdict = await checkLiveTradeQuality(setup);
      return confirmPage(setup, key, liveVerdict);
    }

    // ── POST (action=place): actually place the trade ──────────────────────

    // ── CIRCUIT BREAKER CHECK ──────────────────────────────────────────────
    if (await isCircuitOpen()) {
      return page("Trading Halted", "Circuit breaker is tripped — live trading is automatically halted. Reset via Netlify dashboard or the reset endpoint.", "red");
    }

    // ── HARD HALT CHECK (live accounts only) ──────────────────────────────
    const isLiveAccount = String(setup.accountKey || "").toUpperCase().includes("LIVE");
    if (isLiveAccount) {
      // Build real balance context — day-open balance for drawdown %, live
      // consecutive-loss count — previously both were hardcoded to 0.
      let haltAcct = { accountType: "live", key: setup.accountKey };
      try { haltAcct = getAccountConfig(setup.accountKey); } catch {}
      const balanceCtx = await buildBalanceCtx(haltAcct).catch(() => ({ currentBalance: 0, openBalance: 0, consecLosses: 0 }));
      const haltCheck = await checkHardHalts(balanceCtx, haltAcct, []).catch(() => ({ halted: false }));
      if (haltCheck.halted) {
        return page("Trading Halted", haltCheck.reason, "red");
      }
    }

    // ── SERVER-SIDE IDEMPOTENCY CHECK ─────────────────────────────────────
    // A confirm link can be tapped repeatedly (by design — each tap places
    // again). But two concurrent taps within 30s of each other are a
    // double-submit — deduplicate them.
    const setupHash = [setup.symbol, setup.direction, setup.entry, setup.stopLoss, setup.takeProfit, setup.accountKey, key]
      .join("|");
    try {
      const idempKey = `idem:confirm:${setupHash}`;
      const existing = await store.get(idempKey, { type: "json" }).catch(() => null);
      if (existing?.placedAt && (Date.now() - existing.placedAt) < 30_000) {
        return page("Already placing", "Your previous tap is still being processed. Wait a moment before tapping again.", "amber");
      }
      await store.setJSON(idempKey, { placedAt: Date.now() });
    } catch { /* blobs unavailable — allow through */ }

    const dateStr = today();
    let log;
    try { log = (await store.get(`log:${dateStr}`, { type: "json" })) || { placed: [], count: 0 }; }
    catch { log = { placed: [], count: 0 }; }

    // re-check guardrails at place time
    const gr = checkGuardrails(setup, { type: GUARDRAILS.accountType }, log.count);
    if (!gr.ok) {
      return page("Rejected", "Guardrail check failed: " + gr.reasons.join("; "), "red");
    }

    // re-check live trade quality at place time
    const liveVerdict = await checkLiveTradeQuality(setup);

    // ── COMMITTEE OVERRIDE ─────────────────────────────────────────────────
    // Set COMMITTEE_OVERRIDE=true in Netlify environment variables to bypass
    // the filter block at place-time. Filters still run fully and their results
    // are logged and emailed — the override only lifts the hard reject.
    // Leave unset (or set to anything other than "true") to keep normal enforcement.
    const committeeOverrideEnabled = (ENV.COMMITTEE_OVERRIDE || "").toLowerCase() === "true";

    if (!liveVerdict.accepted) {
      if (committeeOverrideEnabled) {
        // Override active — log the failure but allow through
        console.warn("[COMMITTEE_OVERRIDE] Filter rejected this setup but override is ON — proceeding.", {
          symbol: setup.symbol,
          direction: setup.direction,
          grade: setup.grade,
          filterSummary: liveVerdict.summary,
          timestamp: new Date().toISOString(),
        });
        await sendEmail(
          `⚠️ OVERRIDE ACTIVE — filter flagged ${setup.grade} ${setup.direction} ${setup.symbol} but proceeding`,
          `<p><strong>COMMITTEE_OVERRIDE is ON.</strong> The filter check failed but was bypassed:</p>
           <p>${liveVerdict.summary}</p>
           <p>Filters still ran — this is an audit trail only. Disable <code>COMMITTEE_OVERRIDE</code> in Netlify env vars to restore enforcement.</p>`
        );
        // fall through to place the trade
      } else {
        await sendEmail(
          `🚫 NOT PLACED — filter rejected ${setup.grade} ${setup.direction} ${setup.symbol}`,
          `<p>${liveVerdict.summary}</p><p>This trade was rejected at confirm-time by a fresh trade-quality check. Tap the link again if conditions improve, or set <code>COMMITTEE_OVERRIDE=true</code> in Netlify env vars to bypass.</p>`
        );
        return page("Rejected — trade quality", liveVerdict.summary, "red");
      }
    }

    // place it
    const result = await executeTrade(setup);

    if (result.skipped) {
      // Do NOT delete the pending key — let the user try again after funding
      await sendEmail(
        `⚠️ NOT PLACED — ${setup.grade} ${setup.direction} ${setup.symbol}${setup.accountKey ? " → " + setup.accountKey : ""}`,
        `<p>${result.reason}</p><p>Fund the account and tap the link again to retry.</p>`
      );
      return page("Not placed — unfunded", result.reason + " — tap the link again to retry.", "amber");
    }

    // Success — log it but keep the pending key alive so the link works again
    log.count += 1;
    if (!Array.isArray(log.placed)) log.placed = [];
    log.placed.push(`${key}:${Date.now()}`); // timestamped so each placement is distinct in the log
    await store.setJSON(`log:${dateStr}`, log);
    try { await recordTradeMeta(store, {
      ...setup,
      tp1: setup.tp1 ?? setup.takeProfit,   // TP1 triggers partial close in monitor
      tp2: setup.tp2 ?? null,               // TP2 is the trail target
      size: result.sizePlaced,
      src: "confirm-trade",
    }); } catch {}
    // Do NOT delete pending:${key} — keep it so the link can be tapped again
    await sendEmail(
      `✓ PLACED ${setup.grade} ${setup.direction} ${setup.symbol}${setup.accountKey ? " → " + setup.accountKey : ""} (${result.accountType})`,
      fmtFillEmail(result, setup)
    );

    return page("Order placed ✓", `${setup.direction} ${setup.symbol} sent to TradeLocker (${result.accountType}). Tap the link again to place another order on the same setup.`, "green");
  } catch (e) {
    return page("Error", e.message, "red");
  }
};
