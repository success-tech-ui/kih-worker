// ============================================================
// KIH Execution Config + Guardrails
// The safety layer that sits between a setup and a placed order.
// EVERY mode passes through these checks — enforced in CODE.
//
// v3 — Balance-Aware Alerts (advisory only, never blocking)
//   Balance context is computed and attached to every execution
//   response and confirm/auto email so you always know the account
//   health when you approve. Nothing in here blocks or halts
//   trading based on balance — that decision stays with you.
// ============================================================

import { ACCOUNT_CONSTRAINTS } from "./_dynamic-sizing.mjs";

import { ENV } from "../../shims/env.mjs";
export const EXECUTION_MODE = (ENV.EXECUTION_MODE || "off").toLowerCase();

function num(v, dflt) { return (v != null && v !== "") ? parseFloat(v) : dflt; }
function int(v, dflt) { return (v != null && v !== "") ? parseInt(v) : dflt; }

export function guardrailsFor(account) {
  const type = (account?.accountType || GUARDRAILS.accountType || "demo").toLowerCase();
  const isLive = type === "live";
  const e = ENV;

  const liveDefaults = { risk: 0.5, size: 0.5, trades: 5 };
  // Demo's default risk cap mirrors the dynamic sizer's own hard ceiling
  // (ACCOUNT_CONSTRAINTS.MAX_RISK_PER_TRADE, currently 2%) rather than an
  // independent "1" — previously this was hardcoded lower than what the
  // sizer can legitimately output for an Elite-tier setup (1.5x multiplier),
  // so any strong A+/A setup would size correctly but then always fail this
  // guardrail's risk-ceiling check on demo, even though nothing was
  // actually wrong with the trade.
  const demoRiskCeiling = ACCOUNT_CONSTRAINTS.MAX_RISK_PER_TRADE * 100;
  const baseRisk   = num(e.MAX_RISK_PCT, demoRiskCeiling);
  const baseSize   = num(e.MAX_POSITION_SIZE, 1);
  const baseTrades = int(e.MAX_TRADES_PER_DAY, 3);

  return {
    accountType: type,
    isLive,
    maxRiskPctPerTrade: isLive ? num(e.MAX_RISK_PCT_LIVE, liveDefaults.risk) : num(e.MAX_RISK_PCT_DEMO, baseRisk),
    maxPositionSize:    isLive ? num(e.MAX_POSITION_SIZE_LIVE, liveDefaults.size) : num(e.MAX_POSITION_SIZE_DEMO, baseSize),
    maxTradesPerDay:    isLive ? int(e.MAX_TRADES_PER_DAY_LIVE, liveDefaults.trades) : int(e.MAX_TRADES_PER_DAY_DEMO, baseTrades),
    sizeCaps: isLive ? {
      commodities: num(e.MAX_SIZE_COMMODITIES_LIVE, 0.5),
      forex:       num(e.MAX_SIZE_FOREX_LIVE,       0.5),
      crypto:      num(e.MAX_SIZE_CRYPTO_LIVE,      2),
      shares:      num(e.MAX_SIZE_SHARES_LIVE,      20),
    } : {
      commodities: num(e.MAX_SIZE_COMMODITIES, 1),
      forex:       num(e.MAX_SIZE_FOREX, 1),
      crypto:      num(e.MAX_SIZE_CRYPTO, 10),
      shares:      num(e.MAX_SIZE_SHARES, 100),
    }
  };
}

export const GUARDRAILS = {
  maxRiskPctPerTrade: parseFloat(ENV.MAX_RISK_PCT || "1"),
  maxPositionSize: parseFloat(ENV.MAX_POSITION_SIZE || "1"),
  maxTradesPerDay: parseInt(ENV.MAX_TRADES_PER_DAY || "3"),
  minGradeToTrade: (ENV.MIN_GRADE_TO_TRADE || "A").toUpperCase(),
  accountType: (ENV.TRADELOCKER_ACCOUNT_TYPE || "demo").toLowerCase(),
  liveConfirmed: (ENV.LIVE_TRADING_CONFIRMED || "no").toLowerCase() === "yes"
};

// ============================================================
// BALANCE ALERT THRESHOLDS
// Advisory warnings in emails (BALANCE_ALERT_*) and hard stops (HARD_HALT_*).
//
// Advisory (email-only, never blocks):
//   BALANCE_ALERT_DRAWDOWN_PCT  — warn if down this % from day-open (default 3)
//   BALANCE_ALERT_CONSEC_LOSSES — warn after N consecutive losses (default 3)
//   BALANCE_ALERT_LOW_FLOOR     — warn if balance drops below this amount (default 0 = off)
//
// Hard halts (Fix #3 — blocks execution AND trips circuit breaker):
//   HARD_HALT_DRAWDOWN_PCT      — hard stop if down this % from day-open (default 5)
//   HARD_HALT_CONSEC_LOSSES     — hard stop after N consecutive losses (default 3)
//   HARD_HALT_DAILY_LOSSES      — hard stop after N total losses today (default 5)
//   Set any to 0 to disable that check.
// ============================================================
export const BALANCE_ALERT_CONFIG = {
  drawdownPct:   num(ENV.BALANCE_ALERT_DRAWDOWN_PCT, 3),
  consecLosses:  int(ENV.BALANCE_ALERT_CONSEC_LOSSES, 3),
  lowFloor:      num(ENV.BALANCE_ALERT_LOW_FLOOR, 0),
  tierScaling:  (ENV.BALANCE_TIER_SCALING || "on").toLowerCase() === "on",
};

export const HARD_HALT_CONFIG = {
  drawdownPct:   num(ENV.HARD_HALT_DRAWDOWN_PCT, 5),
  consecLosses:  int(ENV.HARD_HALT_CONSEC_LOSSES, 3),
  dailyLosses:   int(ENV.HARD_HALT_DAILY_LOSSES, 5),
};

// Hard halt check — called at the top of every execute path for LIVE accounts.
// Returns { halted: false } if clear, { halted: true, reason } if blocked.
// Also trips the circuit breaker so live trading stops automatically.
export async function checkHardHalts(balanceContext, account, todayTrades = []) {
  const isLive = (account?.accountType || "demo").toLowerCase() === "live";
  if (!isLive) return { halted: false }; // hard halts only apply to live accounts

  const cfg = HARD_HALT_CONFIG;
  const { currentBalance, openBalance, consecLosses } = balanceContext || {};

  // Check drawdown %
  if (cfg.drawdownPct > 0 && currentBalance != null && openBalance != null && openBalance > 0) {
    const ddPct = ((openBalance - currentBalance) / openBalance) * 100;
    if (ddPct >= cfg.drawdownPct) {
      const reason = `Hard halt: live account down ${ddPct.toFixed(2)}% today (limit ${cfg.drawdownPct}%)`;
      await _tripCB(reason, balanceContext);
      return { halted: true, reason };
    }
  }

  // Check consecutive losses
  if (cfg.consecLosses > 0 && consecLosses != null && consecLosses >= cfg.consecLosses) {
    const reason = `Hard halt: ${consecLosses} consecutive losses (limit ${cfg.consecLosses})`;
    await _tripCB(reason, balanceContext);
    return { halted: true, reason };
  }

  // Check total daily losses
  if (cfg.dailyLosses > 0 && todayTrades.length > 0) {
    const losses = todayTrades.filter(t => t.pnl != null && t.pnl < 0).length;
    if (losses >= cfg.dailyLosses) {
      const reason = `Hard halt: ${losses} losing trades today (limit ${cfg.dailyLosses})`;
      await _tripCB(reason, balanceContext);
      return { halted: true, reason };
    }
  }

  return { halted: false };
}

async function _tripCB(reason, balanceCtx) {
  try {
    const { checkCircuitBreaker } = await import("../circuit-breaker.mjs");
    await checkCircuitBreaker({
      openBalance: balanceCtx?.openBalance,
      currentBalance: balanceCtx?.currentBalance,
    });
    // The CB will trip itself based on its own threshold check — also force it
    // directly since we already know the condition is met.
    const { tripBreaker } = await import("../circuit-breaker.mjs").catch(() => ({ tripBreaker: null }));
    if (typeof tripBreaker === "function") await tripBreaker(reason).catch(() => {});
  } catch (_) { /* non-fatal — the hard halt return value is what stops the trade */ }
}

// Balance tier: recommended risk% based on account size.
// Used by the auto-sizer so lot size stays proportional to the account.
// This is a RECOMMENDATION baked into position sizing — not a hard block.
export function recommendedRiskPct(balance, requestedRisk, isLive) {
  if (!BALANCE_ALERT_CONFIG.tierScaling) return requestedRisk;
  // Zero (or unknown/negative) balance is not a "small account" — it's no
  // funded base to scale against. Treating it as the <$500 tier silently cut
  // requested risk by up to 87.5% (0.25% tier, halved again for live) on
  // accounts that aren't actually under-sized, just unfunded right now.
  // Bypass scaling entirely: use the requested riskPct as-is and let the
  // broker auto-size to its minimum viable lot.
  if (!balance || balance <= 0) return requestedRisk;
  let tierCap;
  if      (balance < 500)   tierCap = 0.25;
  else if (balance < 2000)  tierCap = 0.5;
  else if (balance < 10000) tierCap = 1.0;
  else                      tierCap = Infinity;
  if (isLive) tierCap = isFinite(tierCap) ? tierCap * 0.5 : tierCap;
  const effective = isFinite(tierCap) ? Math.min(requestedRisk, tierCap) : requestedRisk;
  return effective;
}

// Build a balance advisory object — warnings only, no ok/fail.
// Returned alongside every execution result so you can see account
// health in confirm emails and API responses.
export function buildBalanceAdvisory(balanceContext, setup, account) {
  if (!balanceContext) return null;

  const { currentBalance, openBalance, consecLosses } = balanceContext;
  const isLive = (account?.accountType || GUARDRAILS.accountType || "demo").toLowerCase() === "live";
  const warnings = [];

  // Low balance alert
  if (BALANCE_ALERT_CONFIG.lowFloor > 0 && currentBalance != null && currentBalance < BALANCE_ALERT_CONFIG.lowFloor) {
    warnings.push(`⚠️ Balance $${currentBalance.toFixed(2)} is below your alert floor of $${BALANCE_ALERT_CONFIG.lowFloor}`);
  }

  // Daily drawdown alert
  if (BALANCE_ALERT_CONFIG.drawdownPct > 0 && currentBalance != null && openBalance != null && openBalance > 0) {
    const drawdownPct = ((openBalance - currentBalance) / openBalance) * 100;
    if (drawdownPct >= BALANCE_ALERT_CONFIG.drawdownPct) {
      warnings.push(`⚠️ Down ${drawdownPct.toFixed(2)}% today (opened $${openBalance.toFixed(2)}, now $${currentBalance.toFixed(2)}) — consider sitting this one out`);
    }
  }

  // Consecutive loss streak alert
  if (BALANCE_ALERT_CONFIG.consecLosses > 0 && consecLosses != null && consecLosses >= BALANCE_ALERT_CONFIG.consecLosses) {
    warnings.push(`⚠️ ${consecLosses} consecutive losses today — your call, but be selective`);
  }

  // Tier sizing note (informational, not a warning)
  let tierNote = null;
  if (currentBalance === 0 && setup?.riskPct != null) {
    tierNote = `ℹ️ Zero balance — tier scaling bypassed, using requested risk ${setup.riskPct}% as-is (note: sizing still needs a funded balance — fund the account before confirming or the order will size to 0 and nothing will place)`;
  } else if (currentBalance != null && setup?.riskPct != null) {
    const rec = recommendedRiskPct(currentBalance, setup.riskPct, isLive);
    if (rec < setup.riskPct) {
      tierNote = `ℹ️ Risk auto-sized to ${rec}% (requested ${setup.riskPct}%) — proportional to $${currentBalance.toFixed(2)} balance`;
    }
  }

  return {
    currentBalance,
    openBalance,
    consecLosses,
    drawdownPct: (openBalance && currentBalance) ? +((( openBalance - currentBalance) / openBalance) * 100).toFixed(2) : null,
    warnings,   // shown in emails/alerts — never causes rejection
    tierNote,   // informational sizing note
  };
}

export function checkLiveGate(account) {
  const type = (account?.accountType || GUARDRAILS.accountType || "demo").toLowerCase();
  if (type !== "live") return { ok: true, mode: "demo" };
  if (!GUARDRAILS.liveConfirmed) {
    return { ok: false, mode: "live",
      reason: "Live account targeted but LIVE_TRADING_CONFIRMED is not 'yes'. Set it to confirm real-money trading. (Safety lock.)" };
  }
  return { ok: true, mode: "live" };
}

export const GRADE_RANK = { "A+": 5, "A": 4, "B+": 3, "B": 2, "C": 1 };

// Demo auto-execute grade floor — separate from ENFORCE_GRADE_FLOOR (which
// gates the checkGuardrails() call used by every execute path, live and
// demo, and is off by default). This one is demo-auto-execute-specific:
// it decides whether the on-demand/scheduled scan should even ATTEMPT to
// auto-place the top pick on DEMO, so a B+/B/C setup never reaches
// execute.mjs at all. Default floor is "A" (A+ and A both pass, B+ and
// below are skipped) — matches MIN_GRADE_TO_TRADE's default.
export const DEMO_AUTOEXEC_MIN_GRADE = (ENV.DEMO_AUTOEXEC_MIN_GRADE || "A").toUpperCase();

export function demoAutoExecGradeOk(grade) {
  const need = GRADE_RANK[DEMO_AUTOEXEC_MIN_GRADE] ?? 4;
  const have = GRADE_RANK[String(grade || "").toUpperCase()] ?? 0;
  return have >= need;
}

export function maxSizeFor(cls, symbol) {
  const g = parseFloat(ENV.MAX_POSITION_SIZE || "1");
  const pick = (envName, dflt) => {
    const v = ENV[envName];
    return v != null && v !== "" ? parseFloat(v) : dflt;
  };
  const c = String(cls || "").toLowerCase();
  if (symbol === "XAU/USD" || symbol === "XAG/USD" || symbol === "WTI/USD" || c === "commodities")
    return pick("MAX_SIZE_COMMODITIES", g);
  if (c === "forex") return pick("MAX_SIZE_FOREX", g);
  if (c === "crypto") return pick("MAX_SIZE_CRYPTO", 10);
  if (c === "indices" || c === "stocks" || c === "etfs")
    return pick("MAX_SIZE_SHARES", 100);
  return g;
}

function sizeCapFrom(gr, cls, symbol) {
  const c = String(cls || "").toLowerCase();
  if (symbol === "XAU/USD" || symbol === "XAG/USD" || symbol === "WTI/USD" || c === "commodities") return gr.sizeCaps.commodities;
  if (c === "forex") return gr.sizeCaps.forex;
  if (c === "crypto") return gr.sizeCaps.crypto;
  if (c === "indices" || c === "stocks" || c === "etfs") return gr.sizeCaps.shares;
  return gr.maxPositionSize;
}

// Validate a setup. Returns {ok, reasons[]}.
// Balance context is NOT checked here — it is advisory only and handled
// separately via buildBalanceAdvisory(). Nothing in here touches balance.
export function checkGuardrails(setup, account, todayCount, overrides) {
  const reasons = [];
  const gr = guardrailsFor(account);
  if (overrides) {
    if (gr.isLive) {
      if (overrides.maxTradesPerDayLive != null) gr.maxTradesPerDay = overrides.maxTradesPerDayLive;
      if (overrides.riskPctLive != null) gr.maxRiskPctPerTrade = overrides.riskPctLive;
    } else {
      if (overrides.maxTradesPerDay != null) gr.maxTradesPerDay = overrides.maxTradesPerDay;
      if (overrides.riskPct != null) gr.maxRiskPctPerTrade = overrides.riskPct;
    }
  }

  // 1. Grade floor
  if ((ENV.ENFORCE_GRADE_FLOOR || "off").toLowerCase() === "on") {
    const need = GRADE_RANK[GUARDRAILS.minGradeToTrade] ?? 4;
    const have = GRADE_RANK[setup.grade] ?? 0;
    if (have < need) reasons.push(`grade ${setup.grade} below minimum ${GUARDRAILS.minGradeToTrade}`);
  }

  // 2. Required fields
  for (const f of ["symbol", "direction", "entry", "stopLoss"]) {
    if (setup[f] === undefined || setup[f] === null || (typeof setup[f] === "number" && isNaN(setup[f]))) {
      reasons.push(`missing/invalid field: ${f}`);
    }
  }
  if (setup.size !== undefined && setup.size !== null && !(typeof setup.size === "number" && isNaN(setup.size))) {
    if (!(Number(setup.size) > 0)) reasons.push("size provided but not a positive number");
  }
  if (!(Number(setup.riskPct) > 0)) reasons.push("missing/invalid field: riskPct (needed to auto-size)");

  // 3. Stop direction
  if (setup.direction === "Long"  && setup.stopLoss >= setup.entry) reasons.push("long stop not below entry");
  if (setup.direction === "Short" && setup.stopLoss <= setup.entry) reasons.push("short stop not above entry");

  // 4. Risk % ceiling
  if (setup.riskPct != null && setup.riskPct > gr.maxRiskPctPerTrade) {
    reasons.push(`risk ${setup.riskPct}% exceeds ${gr.accountType} cap ${gr.maxRiskPctPerTrade}%`);
  }

  // 5. Size ceiling
  const sizeCap = sizeCapFrom(gr, setup.cls, setup.symbol);
  if (setup.size > sizeCap) {
    reasons.push(`size ${setup.size} exceeds ${gr.accountType} ${setup.cls || "asset"} cap ${sizeCap}`);
  }

  // 6. Daily trade cap
  if (todayCount >= gr.maxTradesPerDay) {
    reasons.push(`${gr.accountType} daily trade cap ${gr.maxTradesPerDay} reached`);
  }

  return { ok: reasons.length === 0, reasons, appliedCaps: gr };
}

export function setupKey(setup, dateStr) {
  return `${dateStr}:${setup.symbol}:${setup.direction}:${setup.entry}:${setup.stopLoss}`;
}

export async function recordTradeMeta(store, s) {
  const dateStr = new Date().toISOString().slice(0, 10);
  const norm = String(s.symbol).replace(/[\/\s_]/g, "").toUpperCase();
  const meta = {
    date: dateStr, symbol: s.symbol, direction: s.direction, grade: s.grade,
    setup: s.setup || "7-agent", entry: s.entry, stopLoss: s.stopLoss,
    takeProfit: s.takeProfit, tp1: s.tp1 ?? s.takeProfit, tp2: s.tp2 ?? null,
    size: s.size, riskPct: s.riskPct,
    trailingEnabled: s.trailingEnabled !== false,  // default true; set false to opt out per-setup
    pnl: s.pnl ?? null, pnlR: s.pnlR ?? null,
    status: s.status || "open", closedAt: s.closedAt || null,
    accountKey: s.accountKey || null, src: s.src || null,
    // Entry-time reasoning — previously never persisted, so nothing could
    // later compare "why this trade was graded A+" against what actually
    // happened. null when not supplied (e.g. manual trades) rather than
    // a fake default, so the post-trade coach can tell "unknown" apart
    // from "genuinely low confluence".
    confluenceScore: s.confluenceScore ?? null,
    actionability: s.actionability ?? null,
    topReasons: Array.isArray(s.topReasons) ? s.topReasons.slice(0, 3) : null,
  };
  try { await store.setJSON(`meta:${dateStr}:${norm}`, meta); } catch {}

  // Mirror to Google Sheets for durable history (Fix #6).
  // Non-blocking — Sheets failure never stops Blobs write or broker response.
  if (meta.status === "closed" || s.pnl != null) {
    import("../audit-log.mjs").then(({ appendTradeToSheet }) => {
      appendTradeToSheet(meta).catch(e =>
        console.warn("[audit-log] Sheets mirror failed (non-fatal):", e.message)
      );
    }).catch(() => {});
  }

  return meta;
}

export function gradeAction(grade, account) {
  const type = (account?.accountType || "").toLowerCase();
  if (type === "live" && (ENV.LIVE_AUTO_OVERRIDE || "no").toLowerCase() !== "yes") {
    return "confirm";
  }
  const rawAuto = ENV.AUTO_GRADES;
  const autoList = (rawAuto === undefined ? "A+,A" : rawAuto)
    .split(",").map(g => g.trim().toUpperCase()).filter(Boolean);
  if (!autoList.length) return "confirm";
  const g = String(grade || "").toUpperCase();
  return autoList.includes(g) ? "auto" : "confirm";
}

export function confirmChannel() {
  return (ENV.CONFIRM_CHANNEL || "email").toLowerCase();
}
