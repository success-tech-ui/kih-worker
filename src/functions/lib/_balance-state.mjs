// ============================================================
// _balance-state.mjs — Day-open balance persistence + consecutive loss counter
//
// Two problems this solves:
//
//  1. checkHardHalts() needs openBalance (the balance at the start of
//     the trading day) to compute the drawdown %. Previously, execute.mjs
//     and confirm-trade.mjs passed accountEquity for BOTH currentBalance
//     and openBalance, so the percentage was always 0 and the drawdown
//     check never fired. This module stores the day-open balance once
//     per calendar day and makes it available to any caller.
//
//  2. checkHardHalts() needs consecLosses. Previously it received 0
//     (hardcoded). This module computes the real consecutive-loss count
//     from today's closed trade history (pnl field) so the halt actually
//     triggers after the configured number of back-to-back losses.
//
// Usage:
//   import { getDayOpenBalance, getConsecLosses, buildBalanceCtx } from "./lib/_balance-state.mjs";
//   const ctx = await buildBalanceCtx(account);
//   const halt = await checkHardHalts(ctx, account, []);
// ============================================================

import { getAccountBalance, fetchClosedTrades } from "./_tradelocker.mjs";
import { getAccountConfig } from "./_accounts.mjs";

import { getStore } from "../../shims/blobs-kv-shim.mjs";
const STORE_NAME = "kih-trades";

async function store() {
  return getStore(STORE_NAME);
}

function todayKey() {
  return new Date().toISOString().slice(0, 10); // YYYY-MM-DD
}

// ── DAY-OPEN BALANCE ─────────────────────────────────────────────────────────
// Called by monitor-positions.mjs on each poll (first call of the day writes
// the value; subsequent calls return it unchanged — it's the OPEN balance,
// not the current balance, so it must not be refreshed during the session).
// Also called lazily by buildBalanceCtx() if monitor hasn't run yet today.

export async function getDayOpenBalance(account) {
  const s = await store().catch(() => null);
  if (!s) return null;
  const key = `day-open-balance:${account.key}:${todayKey()}`;
  try {
    const stored = await s.get(key, { type: "json" });
    if (stored?.balance != null) return stored.balance;
  } catch {}

  // Not set yet — fetch live and store it.
  return storeDayOpenBalance(account, s, key);
}

// Called explicitly by monitor-positions.mjs at the start of each poll
// so the value is always fresh at market open even before the first trade.
export async function refreshDayOpenBalance(account) {
  const s = await store().catch(() => null);
  if (!s) return null;
  const key = `day-open-balance:${account.key}:${todayKey()}`;
  // Only write once per day — if it already exists, do nothing.
  try {
    const existing = await s.get(key, { type: "json" });
    if (existing?.balance != null) return existing.balance;
  } catch {}
  return storeDayOpenBalance(account, s, key);
}

async function storeDayOpenBalance(account, s, key) {
  try {
    const balance = await getAccountBalance(account);
    if (balance == null) return null;
    await s.setJSON(key, { balance, storedAt: new Date().toISOString() });
    return balance;
  } catch {
    return null;
  }
}

// ── CONSECUTIVE LOSS COUNTER ─────────────────────────────────────────────────
// Reads today's closed trades for the account and counts how many of the most
// recent sequential trades were losses (pnl < 0). Stops at the first win.

export async function getConsecLosses(account) {
  try {
    const startOfDay = new Date();
    startOfDay.setUTCHours(0, 0, 0, 0);
    const trades = await fetchClosedTrades(startOfDay.getTime(), Date.now() + 5_000, account);
    if (!Array.isArray(trades) || trades.length === 0) return 0;

    // Sort by close time descending (most recent first).
    const sorted = [...trades].sort((a, b) => (b.closedAt ?? 0) - (a.closedAt ?? 0));
    let count = 0;
    for (const t of sorted) {
      const pnl = typeof t.pnl === "number" ? t.pnl : parseFloat(t.pnl ?? "NaN");
      if (!Number.isFinite(pnl)) continue; // skip unmatched / still-open
      if (pnl < 0) count++;
      else break; // streak broken
    }
    return count;
  } catch {
    return 0; // fail open — don't block trading if history fetch fails
  }
}

// ── CONVENIENCE BUILDER ───────────────────────────────────────────────────────
// Returns the full balanceContext object checkHardHalts() expects.

export async function buildBalanceCtx(account, currentBalance = null) {
  const [dayOpen, consecLosses, liveBalance] = await Promise.all([
    getDayOpenBalance(account),
    getConsecLosses(account),
    currentBalance != null ? Promise.resolve(currentBalance) : getAccountBalance(account),
  ]);

  return {
    currentBalance: liveBalance ?? 0,
    openBalance: dayOpen ?? liveBalance ?? 0, // fall back to current if day-open unavailable
    consecLosses,
  };
}
