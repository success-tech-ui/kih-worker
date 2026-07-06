// ============================================================
// EXECUTE TRADE WITH PORTFOLIO GATE & DYNAMIC SIZING (v4.1)
// Portfolio compatibility + dynamic position sizing gates, now wired to
// REAL account data, REAL open positions, and the REAL broker execution
// path (executeTrade() in _tradelocker.mjs) instead of placeholder stubs.
//
// What changed from v4.0:
//  - getAccountInfo() no longer returns a hardcoded {equity:10000} — it
//    authenticates to the real account via _accounts.mjs/_tradelocker.mjs
//    and reads the actual balance.
//  - getOpenPositions() no longer returns [] — it reads the real
//    open-positions store via _positions.mjs (loadPositions()).
//  - Portfolio-exposure math needs `riskAmount` per position; the real
//    stored shape uses `riskPct`+`size`+`account` instead, so positions are
//    mapped to add a real riskAmount (using the same perPoint contract
//    value used everywhere else in this codebase) before being passed to
//    checkNewTradeCompatibility().
//  - calculatePositionSize() (in _dynamic-sizing.mjs) was fixed separately
//    to multiply by the instrument's contract value (perPoint) so its
//    positionSize output is a broker-correct lot count, not a raw
//    dollarRisk/stopDistance unit count. This file now passes cls/symbol
//    into it so that fix applies.
//  - Order placement now calls executeTrade() from _tradelocker.mjs (auth,
//    instrument resolution, tick/lot-step rounding, small-account true-risk
//    backcalc, TIF retry) instead of an undefined-shape placeOrder(params)
//    call that would have thrown immediately.
//  - Guardrails (_exec-guardrails.mjs) are checked before placing, matching
//    the established pattern in confirm-trade.mjs.
//  - On a successful fill, addPosition() now records the trade in the
//    open-positions store — previously NO execution path in this codebase
//    ever wrote to that store, so it would stay empty forever.
//  - Email uses the real fmtFillEmail()/sendEmail() helpers from
//    _notify.mjs (which already know how to show sizePlaced/riskPctUsed/
//    true-risk-on-minLot) instead of a bespoke inline formatter.
//
// Gates intentionally left as-is per explicit instruction:
//  - Portfolio exposure check (_portfolio-exposure.mjs logic unchanged)
//  - Dynamic sizing tiers/regime multipliers (_dynamic-sizing.mjs tiers
//    unchanged — only the lot-size math was fixed)
//  - Regime detection still receives placeholder {adx:25,volatilityRatio:1}
//    instead of live TA data; wiring that up is a separate task.
// ============================================================

import { checkNewTradeCompatibility } from "./lib/_portfolio-exposure.mjs";
import { calculatePositionSize } from "./lib/_dynamic-sizing.mjs";
import { classifyRegime } from "./lib/_regime-detector.mjs";
import { executeTrade, getAccountBalance } from "./lib/_tradelocker.mjs";
import { getAccountConfig } from "./lib/_accounts.mjs";
import { loadPositions, addPosition } from "./lib/_positions.mjs";
import { checkGuardrails, checkLiveGate, checkHardHalts, buildBalanceAdvisory } from "./lib/_exec-guardrails.mjs";
import { isCircuitOpen, checkCircuitBreaker } from "./circuit-breaker.mjs";
import { sendEmail, fmtFillEmail } from "./lib/_notify.mjs";
import { buildBalanceCtx } from "./lib/_balance-state.mjs";
import { analyzeSymbol } from "./lib/_ta.mjs";

import { getStore } from "../shims/blobs-kv-shim.mjs";
// Same convention as confirm-trade.mjs's inferClass — kept local per this
// codebase's no-circular-import convention (mirrors _routing.mjs/
// _tradelocker.mjs perPointFor as well).
function inferClass(symbol) {
  const s = String(symbol || "").toUpperCase();
  if (s === "XAU/USD" || s === "XAG/USD" || s === "WTI/USD") return "Commodities";
  if (/USD$/.test(s) && /^(BTC|ETH|SOL|XRP|ADA|DOGE|AVAX|LINK|DOT|MATIC|LTC)/.test(s)) return "Crypto";
  if (/^[A-Z]{3}\/[A-Z]{3}$/.test(s)) return "Forex";
  if (/^(QQQ|SPY|DIA|IWM)$/.test(s)) return "Indices";
  if (/^(GLD|SLV|USO|XLE|XLF)$/.test(s)) return "ETFs";
  return "Stocks";
}

function perPointFor(cls, symbol) {
  const c = String(cls || "").toLowerCase();
  if (symbol === "XAU/USD") return 100;
  if (symbol === "XAG/USD") return 5000;
  if (symbol === "WTI/USD" || symbol === "USOIL") return 1000;
  if (c === "forex" && /JPY/.test(symbol)) return 1000;
  if (c === "forex" || c === "major-fx" || c === "commodity-fx") return 100000;
  if (c === "crypto") return 1;
  if (c === "stocks" || c === "stocks-usa" || c === "stocks-eu") return 1;
  if (c === "indices") return 100;
  if (c === "etfs") return 1;
  return 1;
}

export default async (req, context) => {
  // Netlify Functions v2: req is a standard Web Request — req.body is a
  // ReadableStream, not a parsed object. Parse JSON explicitly.
  let _body = {};
  try { _body = await req.json(); } catch { _body = {}; }
  const _params = Object.fromEntries(new URL(req.url).searchParams.entries());
  const {
    symbol = "XAU/USD",
    direction: rawDirection = "Long",
    entryPrice = 0,
    stopLossPrice = 0,
    targetPrice = 0,
    confluenceScore = 55,
    grade = "B",
    accountKey,
    riskPct,
    email = "yes",
    debug = "no",
  } = { ..._params, ..._body };

  // Normalize casing: executeTrade()/placeOrder() check direction === "Long"
  // literally (anything else becomes "sell"). The previous version of this
  // file defaulted to lowercase "long", so accept either casing rather than
  // silently flipping the order side for any caller still sending lowercase.
  const direction = /^short$/i.test(rawDirection) ? "Short" : "Long";

  const doEmail = email !== "no";
  const showDebug = debug === "yes";
  const cls = inferClass(symbol);

  try {
    // ====================================================================
    // STEP 1: LOAD ACCOUNT & POSITION DATA (real, not placeholders)
    // ====================================================================
    const account = getAccountConfig(accountKey);
    const liveGate = checkLiveGate(account);
    if (!liveGate.ok) {
      return new Response(
        JSON.stringify({ ok: false, error: "live_gate_blocked", reason: liveGate.reason }),
        { status: 403 }
      );
    }

    // ── CIRCUIT BREAKER CHECK ──────────────────────────────────────────────
    // Must happen before any balance read or broker call.
    if (await isCircuitOpen()) {
      return new Response(
        JSON.stringify({ ok: false, error: "circuit_breaker_open", reason: "Circuit breaker is tripped — live trading halted. Reset via the circuit-breaker endpoint or Netlify env vars." }),
        { status: 403 }
      );
    }

    const balance = await getAccountBalance(account);
    if (balance == null) {
      return new Response(
        JSON.stringify({ ok: false, error: "balance_unavailable", reason: "Could not authenticate / read balance for this account — check credentials before placing." }),
        { status: 502 }
      );
    }
    const accountEquity = balance;

    // Real open positions from the store, mapped to add `riskAmount` —
    // _portfolio-exposure.mjs's exposure math reduces over p.riskAmount,
    // but the stored shape (_positions.mjs OpenPosition) carries riskPct +
    // size + account instead. Compute riskAmount the same way the rest of
    // the codebase computes dollar risk: stopDistance * perPoint * size.
    const rawPositions = await loadPositions();
    const openPositions = rawPositions.map(p => {
      const stopDist = Math.abs(Number(p.entry) - Number(p.stop));
      const pp = perPointFor(p.cls, p.symbol);
      const riskAmount = Number.isFinite(stopDist) ? stopDist * pp * (Number(p.size) || 0)
        : (Number(p.account) || 0) * ((Number(p.riskPct) || 0) / 100);
      return { ...p, riskAmount };
    });

    if (showDebug) {
      console.log("[ACCOUNT]", { accountKey: account.key, accountType: account.accountType, accountEquity, openPositions: openPositions.length });
    }

    // ====================================================================
    // STEP 2: CONSTRUCT NEW TRADE OBJECT
    // ====================================================================
    const newTrade = {
      symbol,
      direction,
      cls,
      entryPrice: parseFloat(entryPrice),
      stopLossPrice: parseFloat(stopLossPrice),
      targetPrice: parseFloat(targetPrice),
      confluenceScore: parseFloat(confluenceScore),
      grade,
      timestamp: new Date().toISOString(),
    };

    // ====================================================================
    // STEP 3: PORTFOLIO EXPOSURE CHECK (gate logic unchanged)
    // ====================================================================
    // checkNewTradeCompatibility reduces over riskAmount too, so the new
    // trade also needs one for its own weight to be computed correctly:
    // intended $ risk = accountEquity * riskPct/100 (pre-sizing estimate;
    // the authoritative size/risk comes from executeTrade() in step 7).
    const newTradeRiskAmount = accountEquity * ((Number(riskPct) || 1) / 100);
    const portfolio = await checkNewTradeCompatibility(
      { ...newTrade, riskAmount: newTradeRiskAmount },
      openPositions
    );

    if (!portfolio.compatible) {
      console.warn("[PORTFOLIO GATE REJECTED]", {
        reason: portfolio.validation.violations[0]?.type,
        violations: portfolio.validation.violations.length,
      });

      const response = {
        ok: false,
        error: "portfolio_incompatible",
        reason: "portfolio_incompatible",
        recommendation: portfolio.recommendation,
        violations: portfolio.validation.violations,
        exposure: portfolio.exposure,
      };

      if (doEmail) {
        await sendEmail(
          `⛔ Trade Rejected — Portfolio Limit Violation`,
          `<p>${portfolio.recommendation}</p><pre>${JSON.stringify(portfolio.validation.violations, null, 2)}</pre>`
        );
      }

      return new Response(JSON.stringify(response), { status: 400 });
    }

    if (showDebug) {
      console.log("[PORTFOLIO GATE] ✅ PASSED", { compatible: true, exposure: portfolio.exposure });
    }

    // ====================================================================
    // STEP 4: DETECT REGIME FOR SIZING (live TA data from analyzeSymbol)
    // ====================================================================
    let regimeInputs = { adx: 25, volatilityRatio: 1.0 };
    try {
      const taResult = await analyzeSymbol(symbol, {});
      if (taResult?.adx != null && Number.isFinite(taResult.adx)) regimeInputs.adx = taResult.adx;
      if (taResult?.atr != null && taResult?.atrBaseline != null && taResult.atrBaseline > 0) {
        regimeInputs.volatilityRatio = taResult.atr / taResult.atrBaseline;
      }
    } catch { /* fall through to defaults */ }

    const regimeDetection = classifyRegime(
      regimeInputs,
      { equityIndex: 0 },
      {}
    );
    const regime = regimeDetection.detectedRegime?.id || "unknown";

    if (showDebug) {
      console.log("[REGIME]", { regime, confidence: regimeDetection.confidence });
    }

    // ====================================================================
    // STEP 5: CALCULATE DYNAMIC POSITION SIZE (gate logic unchanged;
    // lot-size math fixed in _dynamic-sizing.mjs to use perPoint)
    // ====================================================================
    const sizing = calculatePositionSize({
      accountEquity,
      entryPrice: newTrade.entryPrice,
      stopLossPrice: newTrade.stopLossPrice,
      confluenceScore: newTrade.confluenceScore,
      regime,
      symbol,
      cls,
      openRiskToday: calculateDailyRiskUsed(rawPositions, accountEquity),
      openRiskWeek: calculateWeeklyRiskUsed(rawPositions, accountEquity),
    });

    if (showDebug) {
      console.log("[DYNAMIC SIZING]", {
        confluenceTier: sizing.confluenceTier.tier,
        regimeAdjustment: sizing.regimeAdjustment.description,
        finalSize: sizing.positionSize,
        riskPercent: sizing.percentRisk,
      });
    }

    // ====================================================================
    // STEP 6: GUARDRAILS CHECK (same gate confirm-trade.mjs uses)
    // ====================================================================
    const setup = {
      symbol: newTrade.symbol,
      direction: newTrade.direction,
      cls,
      entry: newTrade.entryPrice,
      stopLoss: newTrade.stopLossPrice,
      takeProfit: newTrade.targetPrice,
      grade: newTrade.grade,
      confluenceScore: newTrade.confluenceScore,
      riskPct: Number(riskPct) || parseFloat(sizing.percentRisk) || 1,
      accountKey: account.key,
    };

    // ── UNIFIED DAILY TRADE COUNTER ───────────────────────────────────────
    // Uses the same log:{dateStr} key that confirm-trade.mjs writes so every
    // order-placing path sees the same authoritative count — not per-endpoint
    // local state based on open positions (which drops closed trades).
    let todayCount = 0;
    try {
      const _blobStore = getStore("kih-trades");
      const _dateStr = new Date().toISOString().slice(0, 10);
      const _log = await _blobStore.get(`log:${_dateStr}`, { type: "json" }).catch(() => null);
      todayCount = _log?.count ?? 0;
    } catch { todayCount = rawPositions.length; } // fallback to position count if blobs unavailable

    // ── HARD HALT CHECK (live accounts only) ──────────────────────────────
    // Build real balance context: day-open balance (not current equity) for
    // drawdown %, and live consecutive-loss count — previously both were 0.
    const balanceContext = await buildBalanceCtx(account, accountEquity).catch(() => ({
      currentBalance: accountEquity, openBalance: accountEquity, consecLosses: 0
    }));
    const haltCheck = await checkHardHalts(balanceContext, account, []).catch(() => ({ halted: false }));
    if (haltCheck.halted) {
      return new Response(
        JSON.stringify({ ok: false, error: "hard_halt", reason: haltCheck.reason }),
        { status: 403 }
      );
    }

    const gr = checkGuardrails(setup, account, todayCount);
    if (!gr.ok) {
      const response = { ok: false, error: "guardrail_rejected", reasons: gr.reasons };
      if (doEmail) {
        await sendEmail(
          `🚫 Trade Rejected — Guardrail`,
          `<p>${gr.reasons.join("; ")}</p>`
        );
      }
      return new Response(JSON.stringify(response), { status: 400 });
    }

    // ====================================================================
    // STEP 6b: SERVER-SIDE IDEMPOTENCY CHECK
    // Button-disable stops a physical double-tap but a network retry or
    // duplicate POST will still reach here. Hash the key trade params and
    // reject if we've already placed this exact setup in the last 60s.
    // ====================================================================
    const setupHash = [setup.symbol, setup.direction, setup.entry, setup.stopLoss, setup.takeProfit, account.key]
      .join("|");
    try {
      const idempStore = getStore("kih-trades");
      const idempKey = `idem:execute:${setupHash}`;
      const existing = await idempStore.get(idempKey, { type: "json" }).catch(() => null);
      if (existing?.placedAt && (Date.now() - existing.placedAt) < 60_000) {
        return new Response(
          JSON.stringify({ ok: false, error: "duplicate_request", reason: "Identical trade already placed within the last 60 seconds.", orderId: existing.orderId }),
          { status: 409 }
        );
      }
      // Reserve the key optimistically — will update with orderId on success.
      await idempStore.setJSON(idempKey, { placedAt: Date.now(), orderId: null });
    } catch { /* blobs unavailable — allow through, don't block trading */ }

    // ====================================================================
    // STEP 7: PLACE TRADE — real broker execution via executeTrade()
    // (auth, instrument resolution, tick/lot-step rounding, small-account
    // true-risk backcalc, TIF retry all happen inside this call).
    // size is intentionally omitted so executeTrade() auto-sizes from the
    // account's REAL balance and riskPct — sizing.positionSize above is a
    // pre-trade estimate for the gates/email, not what gets sent to the
    // broker; the authoritative size is whatever executeTrade() computes
    // and rounds against live instrument data.
    // ====================================================================
    let result;
    try {
      result = await executeTrade({
        symbol: setup.symbol,
        direction: setup.direction,
        stopLoss: setup.stopLoss,
        takeProfit: setup.takeProfit,
        entry: setup.entry,
        cls: setup.cls,
        riskPct: setup.riskPct,
        accountKey: account.key,
      });
    } catch (e) {
      if (doEmail) {
        await sendEmail(
          `🚫 NOT PLACED — ${setup.grade} ${setup.direction} ${setup.symbol}`,
          `<p>${e.message}</p>`
        );
      }
      return new Response(JSON.stringify({ ok: false, error: "execution_failed", reason: e.message }), { status: 400 });
    }

    if (result.skipped) {
      if (doEmail) {
        await sendEmail(
          `⚠️ NOT PLACED — ${setup.grade} ${setup.direction} ${setup.symbol}${account.key ? " → " + account.key : ""}`,
          `<p>${result.reason}</p>`
        );
      }
      return new Response(JSON.stringify({ ok: false, error: "execution_skipped", reason: result.reason }), { status: 400 });
    }

    // ====================================================================
    // STEP 8: RECORD THE OPEN POSITION (previously never written anywhere)
    // ====================================================================
    // Also update the idempotency key with the real orderId so duplicate
    // retries return the original result rather than an opaque 409.
    try {
      const idempStore = getStore("kih-trades");
      const idempKey = `idem:execute:${[setup.symbol, setup.direction, setup.entry, setup.stopLoss, setup.takeProfit, account.key].join("|")}`;
      await idempStore.setJSON(idempKey, { placedAt: Date.now(), orderId: result.orderId });
    } catch {}
    try {
      await addPosition({
        symbol: setup.symbol,
        direction: setup.direction,
        entry: setup.entry,
        stop: setup.stopLoss,
        tp1: setup.tp1 ?? setup.takeProfit,  // TP1 = partial-close trigger
        tp2: setup.tp2 ?? null,              // TP2 = trail target (optional; defaults to null → no Phase B)
        size: result.sizePlaced,
        account: result.balance,
        riskPct: result.riskPctUsed ?? setup.riskPct,
        grade: setup.grade,
        confluenceScore: setup.confluenceScore,
        cls: setup.cls,
      });
    } catch (e) {
      console.error("[execute] addPosition failed after a successful fill:", e.message);
    }

    // ── INCREMENT UNIFIED DAILY COUNTER ───────────────────────────────────
    try {
      const _blobStore = getStore("kih-trades");
      const _dateStr = new Date().toISOString().slice(0, 10);
      const _log = await _blobStore.get(`log:${_dateStr}`, { type: "json" }).catch(() => null) || { placed: [], count: 0 };
      _log.count = (_log.count || 0) + 1;
      if (!Array.isArray(_log.placed)) _log.placed = [];
      _log.placed.push(`execute:${Date.now()}`);
      await _blobStore.setJSON(`log:${_dateStr}`, _log);
    } catch (e) {
      console.warn("[execute] Failed to increment unified trade counter:", e.message);
    }

    // ====================================================================
    // STEP 9: SEND CONFIRMATION EMAIL (real helper, shows sizePlaced/riskPctUsed)
    // ====================================================================
    if (doEmail) {
      await sendEmail(
        `✓ PLACED ${setup.grade} ${setup.direction} ${setup.symbol}${account.key ? " → " + account.key : ""} (${result.accountType})`,
        fmtFillEmail(result, setup)
      );
    }

    // ====================================================================
    // RETURN EXECUTION RESULT
    // ====================================================================
    return new Response(
      JSON.stringify({
        ok: true,
        orderId: result.orderId,
        symbol: setup.symbol,
        direction: setup.direction,
        sizePlaced: result.sizePlaced,
        entryPrice: setup.entry,
        stopLoss: setup.stopLoss,
        takeProfit: setup.takeProfit,
        regime,
        sizing: {
          confluenceTier: sizing.confluenceTier.tier,
          confluenceScore: newTrade.confluenceScore,
          riskPctRequested: result.riskPctRequested,
          riskPctUsed: result.riskPctUsed,
        },
        accountKey: account.key,
        accountType: result.accountType,
        balance: result.balance,
        ...(result.enteredWithoutSL ? {
          enteredWithoutSL: true,
          slAttachedAfterFallback: result.slAttachedAfterFallback,
          ...(result.warning ? { warning: result.warning } : {}),
        } : {}),
        timestamp: new Date().toISOString(),
      }),
      { headers: { "Content-Type": "application/json" } }
    );
  } catch (e) {
    console.error("[EXECUTION ERROR]", e);
    return new Response(
      JSON.stringify({ ok: false, error: e.message }),
      { status: 500 }
    );
  }
};

// ====================================================================
// HELPER FUNCTIONS
// ====================================================================

function calculateDailyRiskUsed(positions, accountEquity) {
  if (!accountEquity) return 0;
  return positions
    .filter(p => isToday(p.openedAt))
    .reduce((sum, p) => sum + ((Number(p.riskPct) || 0) / 100), 0);
}

function calculateWeeklyRiskUsed(positions, accountEquity) {
  if (!accountEquity) return 0;
  return positions
    .filter(p => isThisWeek(p.openedAt))
    .reduce((sum, p) => sum + ((Number(p.riskPct) || 0) / 100), 0);
}

function isToday(date) {
  if (!date) return false;
  const d = new Date(date);
  const today = new Date();
  return d.toDateString() === today.toDateString();
}

function isThisWeek(date) {
  if (!date) return false;
  const d = new Date(date);
  const now = new Date();
  const weekAgo = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
  return d > weekAgo;
}
