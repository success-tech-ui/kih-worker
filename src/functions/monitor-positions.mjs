// ============================================================
// KIH Position Monitor — four jobs in one scheduled run:
//
//  1. PROXIMITY ALERTS — fires when price is within X% of your
//     SL or TP. De-duped so you get ONE alert per level per
//     position. Threshold: settings.alertProximityPct (panel)
//     or ALERT_PROXIMITY_PCT env, default 15%.
//
//  2. LIVE SL/TP TRACKING — reads the live open-orders list
//     from TradeLocker so SL/TP prices reflect what you currently
//     have set on the platform, even after you drag them. Falls
//     back to the placement meta blob if orders endpoint fails.
//
//  3. TRAILING STOP-LOSS (two phases):
//
//     Phase A — BREAKEVEN at TP1:
//       Once price touches or passes TP1, the SL is moved to
//       entry price plus a small buffer (default 5% of 1R) on
//       the favorable side. Polling is every 5 minutes, not
//       tick-by-tick, so the buffer absorbs slippage from price
//       moving between polls — without it a stop placed at exact
//       entry can still fill worse than true break-even on a fast
//       reversal. Fires once per position.
//
//     Phase B — TRAIL to TP2:
//       After breakeven is locked in, the SL follows price by
//       a fixed distance = the original entry→SL distance (1R).
//       It only moves in the profitable direction — never back.
//       When price reaches TP2, the SL is at or past TP1,
//       locking in most of the move even on a late reversal.
//
//     Both phases send an email + SMS when the SL moves so you
//     know exactly what happened. TradeLocker PATCH is used to
//     modify the live position on your account.
//
//  4. CLOSE DETECTION — compares open-position snapshots each
//     poll. When a position disappears, checks ordersHistory to
//     determine SL hit, TP hit, or manual close, then fires the
//     appropriate "STOPPED OUT / TP HIT" alert.
//
// Schedule: every 5 minutes (Netlify cron).
// GET /.netlify/functions/monitor-positions  also works on demand.
// ============================================================
import { authenticate, getAccount, getPositions, getCurrentPrice, getQuote, getClosedTrades, modifyPositionSL, closePartial } from "./lib/_tradelocker.mjs";
import { listAccountKeys, getAccountConfig } from "./lib/_accounts.mjs";
import { sendEmail, sendSMS } from "./lib/_notify.mjs";
import { loadSettings } from "./settings.mjs";
import { refreshDayOpenBalance } from "./lib/_balance-state.mjs";

import { getStore } from "../shims/blobs-kv-shim.mjs";
import { ENV } from "../shims/env.mjs";
const STORE = "kih-trades";
async function blobStore() {
  return getStore(STORE);
}
function json(obj, status = 200) {
  return new Response(JSON.stringify(obj, null, 2), { status, headers: { "Content-Type": "application/json" } });
}

// ---- Proximity threshold ----
function proximityFrac(settings) {
  const pct = settings.alertProximityPct ?? parseFloat(ENV.ALERT_PROXIMITY_PCT || "15");
  return Math.max(0.01, Math.min(0.9, pct / 100));
}

// ---- Fetch live open orders indexed by positionId → { sl, tp } ----
// SL and TP are bracket orders attached to the position. Their `price`
// field is the current level even if you dragged them after entry.
async function fetchLiveOrders(token, accountId, accNum, accountType) {
  const base = accountType === "live"
    ? "https://live.tradelocker.com/backend-api"
    : "https://demo.tradelocker.com/backend-api";
  const TIMEOUT_MS = 8_000;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
    let res;
    try {
      res = await fetch(`${base}/trade/accounts/${accountId}/orders`, {
        headers: { Authorization: `Bearer ${token}`, accNum: String(accNum), Accept: "application/json" },
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }
    if (!res.ok) return {};
    const data = await res.json();
    const rows = data.orders || data.d?.orders || data.d || [];
    const index = {};
    for (const row of (Array.isArray(rows) ? rows : [])) {
      const posId = String(row.positionId ?? row[16] ?? "");
      if (!posId || posId === "undefined") continue;
      const type = String(row.type ?? row[5] ?? "").toLowerCase();
      const price = parseFloat(row.price ?? row.stopPrice ?? row[9] ?? 0);
      if (!index[posId]) index[posId] = {};
      if (type.includes("stop")) index[posId].sl = price;
      if (type.includes("limit") || type.includes("tp")) index[posId].tp = price;
    }
    return index;
  } catch { return {}; }
}

// ---- Resolve SL/TP: live orders first, meta blob as fallback ----
async function resolveLevels(store, liveOrders, positionId, instrumentId) {
  const live = liveOrders[String(positionId)] || {};
  if (live.sl != null && live.tp != null) {
    return { sl: live.sl, tp: live.tp, source: "live-orders" };
  }
  const meta = await findMeta(store, instrumentId);
  return {
    sl: live.sl ?? meta?.stopLoss ?? null,
    tp: live.tp ?? meta?.takeProfit ?? null,
    source: live.sl != null || live.tp != null ? "live-orders+meta" : "meta-only"
  };
}

async function findMeta(store, instrumentId) {
  try {
    const today = new Date().toISOString().slice(0, 10);
    const list = await store.list({ prefix: `meta:${today}` });
    for (const b of (list.blobs || [])) {
      const m = await store.get(b.key, { type: "json" });
      if (m && String(m.instrumentId || "") === String(instrumentId)) return m;
      if (m && m.symbol) return m;
    }
  } catch {}
  return null;
}

// ---- Trailing SL state helpers ----
// Stored per position: { beDone, trailSL, phase }
async function loadTrailState(store, accountKey, positionId) {
  try {
    return (await store.get(`trail:${accountKey}:${positionId}`, { type: "json" })) || {};
  } catch { return {}; }
}
async function saveTrailState(store, accountKey, positionId, state) {
  try { await store.setJSON(`trail:${accountKey}:${positionId}`, state); } catch {}
}
async function clearTrailState(store, accountKey, positionId) {
  try { await store.delete(`trail:${accountKey}:${positionId}`); } catch {}
}

// ---- PHASE A: Move SL to breakeven once price gets close enough to TP1 ----
// tp1: the first take-profit level
// entry: the original open price
// currentSL: the SL currently on the position (from live orders or meta)
// triggerPct: how far along the entry->TP1 distance price must travel before
//   BE fires, as a fraction (0-1). 1.0 = old behavior (must fully reach TP1).
//   0.85 = fires once price is 85% of the way to TP1, i.e. within the last
//   15% of the move — locks in the trade risk-free slightly before the
//   target prints instead of waiting for an exact TP1 touch that a fast
//   market (or this monitor's 5-min poll cadence) might blow straight
//   through without ever registering as "at TP1".
// bufferAmount: price-unit cushion added on the FAVORABLE side of entry, so
//   the BE stop sits at entry+buffer (long) / entry-buffer (short) instead of
//   exactly entry. This is poll-based monitoring (5-min cron, not tick
//   streaming) — price can blow through the trigger and snap back between
//   polls, so a stop placed at exact entry can still get filled at a worse
//   price than "true" break-even on a fast reversal. The buffer absorbs that
//   slippage so you close at a small guaranteed profit instead of a
//   worse-than-BE fill. Pass 0 for the old exact-entry behavior.
// Returns the new SL if a move was made, null otherwise.
async function checkBreakeven(price, isLong, entry, tp1, currentSL, trailState, bufferAmount = 0, triggerPct = 1.0) {
  if (trailState.beDone) return null; // already done
  if (tp1 == null || isNaN(tp1)) return null;
  if (entry == null || isNaN(entry)) return null;

  // Clamp to a sane range — 0 would trigger instantly on entry (no protection
  // gained at all) and >1 would require overshooting TP1, defeating the point
  // of an early trigger. 0 < triggerPct <= 1.
  const pct = Math.min(1, Math.max(0.01, triggerPct || 1.0));
  const tp1Distance = tp1 - entry; // signed: positive for longs, negative for shorts
  const triggerPrice = entry + tp1Distance * pct;
  const tp1Hit = isLong ? price >= triggerPrice : price <= triggerPrice;
  if (!tp1Hit) return null;

  const buf = Math.max(0, bufferAmount || 0);
  const beSL = isLong ? entry + buf : entry - buf;

  // Don't let the buffered BE level cross price itself (would instantly
  // close the position at a loss relative to where it's quoted right now) —
  // clamp it back to just inside current price if TP1/buffer math overshoots.
  const safeBeSL = isLong ? Math.min(beSL, price) : Math.max(beSL, price);

  // Only move SL if it's still below entry (long) or above entry (short)
  // i.e. don't move it backwards if it's already past entry+buffer
  const alreadyBE = isLong ? currentSL >= safeBeSL : currentSL <= safeBeSL;
  if (alreadyBE) return null;
  return safeBeSL;
}

// ---- PHASE B: Trail SL toward TP2 ----
// trailDistance: how many price units behind price to trail (= original 1R = entry - originalSL)
// Returns the new SL if it should move, null if no move needed.
function checkTrailSL(price, isLong, currentSL, trailDistance, tp2) {
  if (!trailDistance || trailDistance <= 0) return null;
  if (tp2 == null || isNaN(tp2)) return null;
  // Ideal trail position = price minus distance (long) or price plus distance (short)
  const idealSL = isLong ? price - trailDistance : price + trailDistance;
  // Never move SL backwards (only ratchet in profitable direction)
  const wouldImprove = isLong ? idealSL > currentSL : idealSL < currentSL;
  if (!wouldImprove) return null;
  // Don't overshoot TP2 with the SL (that would close the trade via SL at TP2 price)
  const cappedSL = isLong
    ? Math.min(idealSL, tp2 - trailDistance * 0.1)  // stay 10% of 1R below TP2
    : Math.max(idealSL, tp2 + trailDistance * 0.1);
  return cappedSL;
}

// ---- Close detection snapshot ----
async function loadSnapshot(store, accountKey) {
  try { return (await store.get(`pos-snapshot:${accountKey}`, { type: "json" })) || {}; }
  catch { return {}; }
}
async function saveSnapshot(store, accountKey, snapshot) {
  try { await store.setJSON(`pos-snapshot:${accountKey}`, snapshot); } catch {}
}

async function detectCloseReason(token, accountId, accNum, accountType, positionId, closedAfterMs) {
  try {
    const rows = await getClosedTrades(token, accountId, accNum, closedAfterMs - 60_000, Date.now() + 5_000, accountType);
    for (const row of rows) {
      const r = Array.isArray(row) ? { positionId: row[16], type: String(row[5] || ""), status: String(row[6] || "") } : row;
      if (String(r.positionId) !== String(positionId)) continue;
      const t = String(r.type || r.orderType || "").toLowerCase();
      const s = String(r.status || "").toLowerCase();
      if (t.includes("stop") || s.includes("stop")) return "SL";
      if (t.includes("limit") || t.includes("tp") || s.includes("tp")) return "TP";
      if (s.includes("fill") || s.includes("manual") || s.includes("close")) return "manual";
    }
  } catch {}
  return "unknown";
}

// ---- Main handler ----
export default async (req) => {
  const settings = await loadSettings();
  const frac = proximityFrac(settings);
  const store = await blobStore();
  let alertState = {};
  try { alertState = (await store.get("alert-state", { type: "json" })) || {}; } catch {}

  const keys = listAccountKeys().filter(k => { try { getAccountConfig(k); return true; } catch { return false; } });
  const out = [];
  const now = Date.now();

  for (const key of keys) {
    let cfg; try { cfg = getAccountConfig(key); } catch { continue; }
    try {
      const token = await authenticate(cfg);
      const acc = await getAccount(token, cfg.accountType, cfg.accNum);

      // ---- Store / refresh day-open balance for hard-halt drawdown checks ----
      // This runs on every 5-min poll but only writes once per calendar day
      // (subsequent calls on the same day return the stored value unchanged).
      await refreshDayOpenBalance(cfg).catch(() => {});

      const prevSnapshot = await loadSnapshot(store, key);
      const [positions, liveOrders] = await Promise.all([
        getPositions(token, acc.id, acc.accNum, cfg.accountType),
        fetchLiveOrders(token, acc.id, acc.accNum, cfg.accountType)
      ]);

      // Build current snapshot
      const currentSnapshot = {};
      for (const p of positions) {
        if (p?.positionId) currentSnapshot[String(p.positionId)] = {
          instrumentId: p.instrumentId, side: p.side, qty: p.qty,
          openPrice: p.openPrice, seenAt: now
        };
      }

      // ---- 4. CLOSE DETECTION ----
      for (const [posId, prev] of Object.entries(prevSnapshot)) {
        if (currentSnapshot[posId]) continue;
        const reason = await detectCloseReason(token, acc.id, acc.accNum, cfg.accountType, posId, prev.seenAt || (now - 300_000));
        await fireCloseAlert(settings, key, cfg.accountType, posId, prev, reason);
        await clearTrailState(store, key, posId);
        out.push({ account: key, event: "closed", positionId: posId, reason });
      }
      await saveSnapshot(store, key, currentSnapshot);

      // ---- 1 + 2 + 3. PROXIMITY ALERTS + TRAILING SL ----
      for (const p of positions) {
        if (!p || !p.instrumentId) continue;
        const quote = await getQuote(token, acc.id, acc.accNum, p.instrumentId, cfg.accountType).catch(() => null);
        const price = quote?.price ?? null;
        if (price == null) continue;

        const entry = p.openPrice;
        const isLong = String(p.side).toLowerCase() === "buy";
        const { sl, tp, source } = await resolveLevels(store, liveOrders, p.positionId, p.instrumentId);

        // Load the full meta for tp1, tp2, and trailing opt-out
        const meta = await findMeta(store, p.instrumentId);
        const tp1 = meta?.tp1 ?? tp;   // TP1 is where breakeven triggers
        const tp2 = meta?.tp2 ?? null; // TP2 is the final target
        const trailingEnabled = meta?.trailingEnabled !== false; // default on

        // ---- 3. TRAILING SL ----
        if (trailingEnabled && sl != null && entry != null) {
          const trailState = await loadTrailState(store, key, p.positionId);
          const originalRisk = Math.abs(entry - (meta?.stopLoss ?? sl)); // 1R distance

          // BE buffer: cost-aware, not arbitrary. Professional rule is "BE
          // means BE after cost" — the buffer's job is to clear the spread
          // (the one thing guaranteed to eat into an exact-entry stop) plus
          // a small slippage allowance, since this monitor polls every 5min
          // rather than reading ticks and price can move between checks.
          //   buffer = max( spreadMultiplier × live spread,  floorPct × 1R )
          // The live spread covers cost on the instrument as quoted RIGHT
          // NOW (so it's correct through session changes — FX/metals spreads
          // widen a lot around rollover and low-liquidity hours). The floor
          // is a fallback only — it protects against a missing/zero spread
          // read, it isn't the primary sizing logic.
          const spreadMultiplier = parseFloat(meta?.beSpreadMultiplier ?? ENV.BE_SPREAD_MULTIPLIER ?? "1.5");
          const floorPct = parseFloat(meta?.beFloorPct ?? ENV.BE_FLOOR_PCT ?? "1") / 100;
          const spreadCost = quote?.spread != null && quote.spread > 0 ? quote.spread * spreadMultiplier : 0;
          const floorCost = originalRisk > 0 ? originalRisk * floorPct : 0;
          const beBufferAmount = Math.max(spreadCost, floorCost);
          // Which input actually won the max() — if "floor" keeps showing up
          // in logs after deploy, that means getQuote() isn't returning a
          // usable spread on this account/broker and the buffer is silently
          // running on the floor fallback instead of live spread. That's the
          // exact thing to watch for on the first live BE trigger.
          const beBufferSource = spreadCost >= floorCost && spreadCost > 0 ? "spread" : "floor";

          // BE trigger point: fraction of the entry->TP1 distance price must
          // cover before breakeven fires. Default 0.85 = fires with 15%
          // still left to run to TP1 (per-position override via meta.beTriggerPct,
          // global override via BE_TRIGGER_PCT env var). 1.0 restores the
          // old "must fully reach TP1" behavior.
          const rawTriggerPct = parseFloat(meta?.beTriggerPct ?? ENV.BE_TRIGGER_PCT ?? "0.85");
          const beTriggerPct = Number.isFinite(rawTriggerPct) ? Math.min(1, Math.max(0.01, rawTriggerPct)) : 0.85;

          // Phase A: breakeven at (or slightly before) TP1
          const beNewSL = await checkBreakeven(price, isLong, entry, tp1, sl, trailState, beBufferAmount, beTriggerPct);
          if (beNewSL != null) {
            const result = await modifyPositionSL(key, p.positionId, beNewSL);
            trailState.beDone = true;
            trailState.trailSL = beNewSL;
            trailState.phase = "breakeven";
            await saveTrailState(store, key, p.positionId, trailState);
            await fireTrailAlert(settings, key, cfg.accountType, p, "BREAKEVEN", entry, beNewSL, price, tp1, result);
            out.push({
              account: key, position: p.positionId, event: "trail-breakeven",
              newSL: beNewSL, price,
              spread: quote?.spread ?? null,
              bid: quote?.bid ?? null,
              ask: quote?.ask ?? null,
              beBuffer: +beBufferAmount.toFixed(6),
              beBufferSource,
              beTriggerPct,
              spreadCost: +spreadCost.toFixed(6),
              floorCost: +floorCost.toFixed(6),
              result: result.ok ? "ok" : result.error,
            });
          }

          // Phase C: PARTIAL CLOSE at TP1 (50% scale-out)
          // Fires once per position when price first hits TP1, BEFORE Phase B
          // trail begins. Closes half the position at the market to lock in
          // realised P&L; the remainder stays open with the trailing SL.
          // Gate: trailState.partialDone must be false/unset, tp1 must be set,
          // and the position must have at least 2× the broker's minimum lot size
          // (so the remainder isn't below minLot and still tradeable).
          const partialPct = parseFloat(meta?.partialClosePct ?? ENV.PARTIAL_CLOSE_PCT ?? "50") / 100;
          if (
            !trailState.partialDone &&
            tp1 != null && !isNaN(tp1) &&
            p.qty > 0 &&
            (isLong ? price >= tp1 : price <= tp1)
          ) {
            const closeQty = roundLots(p.qty * partialPct, meta?.lotStep);
            const remainQty = roundLots(p.qty - closeQty, meta?.lotStep);
            const minLot = meta?.minLot ?? 0.01;

            if (closeQty >= minLot && remainQty >= minLot) {
              // Closing side is opposite to the open side
              const closeSide = isLong ? "sell" : "buy";
              const pcResult = await closePartial(cfg, {
                positionId: p.positionId,
                closeQty,
                side: closeSide,
                instrumentId: p.instrumentId,
                routeId: p.routeId ?? null,
              });
              trailState.partialDone = true;
              trailState.partialQty = closeQty;
              trailState.partialPrice = price;
              trailState.remainQty = remainQty;
              await saveTrailState(store, key, p.positionId, trailState);
              await firePartialCloseAlert(settings, key, cfg.accountType, p, price, tp1, closeQty, remainQty, partialPct, pcResult);
              out.push({
                account: key, position: p.positionId, event: "partial-close",
                closedQty: closeQty, remainQty, price,
                result: pcResult.ok ? "ok" : (pcResult.error ?? pcResult.response?.message ?? "failed"),
              });
            } else {
              // Position too small to split — flag in state so we don't retry on every poll
              trailState.partialDone = true;
              trailState.partialSkipped = "qty_too_small";
              await saveTrailState(store, key, p.positionId, trailState);
              out.push({ account: key, position: p.positionId, event: "partial-close-skipped", reason: "qty_too_small_after_rounding", qty: p.qty, minLot });
            }
          }

          // Phase B: trail toward TP2 (only after breakeven is locked)
          if (trailState.beDone && tp2 != null && originalRisk > 0) {
            const currentTrailSL = trailState.trailSL ?? sl;
            const newTrailSL = checkTrailSL(price, isLong, currentTrailSL, originalRisk, tp2);
            if (newTrailSL != null) {
              const result = await modifyPositionSL(key, p.positionId, newTrailSL);
              trailState.trailSL = newTrailSL;
              trailState.phase = "trailing";
              await saveTrailState(store, key, p.positionId, trailState);
              await fireTrailAlert(settings, key, cfg.accountType, p, "TRAILING SL", currentTrailSL, newTrailSL, price, tp2, result);
              out.push({ account: key, position: p.positionId, event: "trail-moved", from: currentTrailSL, to: newTrailSL, price, result: result.ok ? "ok" : result.error });
            }
          }
        }

        // ---- 1. PROXIMITY ALERTS ----
        for (const [level, name] of [[sl, "STOP LOSS"], [tp, "TAKE PROFIT"]]) {
          if (level == null || isNaN(level) || !entry) continue;
          const total = Math.abs(level - entry);
          if (!total) continue;
          const remaining = Math.abs(level - price);
          const covered = 1 - (remaining / total);
          const movingToward = name === "TAKE PROFIT"
            ? (isLong ? price > entry : price < entry)
            : (isLong ? price < entry : price > entry);
          if (covered >= (1 - frac) && movingToward) {
            const levelKey = `${key}:${p.positionId}:${name}:${Math.round(level * 10000)}`;
            const stateKey = `${key}:${p.positionId}:${name}`;
            const storedLevelKey = alertState[`${stateKey}:levelKey`];
            if (storedLevelKey && storedLevelKey !== levelKey) delete alertState[stateKey];
            if (alertState[stateKey]) continue;
            alertState[stateKey] = now;
            alertState[`${stateKey}:levelKey`] = levelKey;
            await fireAlert(settings, key, cfg.accountType, p, name, level, price, covered, source);
            out.push({ account: key, position: p.positionId, level: name, price, covered: +(covered * 100).toFixed(1), levelSource: source });
          }
        }
      }
    } catch (e) { out.push({ account: key, error: e.message }); }
  }

  const cutoff = now - 3 * 24 * 60 * 60 * 1000;
  for (const k of Object.keys(alertState)) {
    if (typeof alertState[k] === "number" && alertState[k] < cutoff) delete alertState[k];
  }
  await store.setJSON("alert-state", alertState);

  return json({ ok: true, alertsSent: out.filter(o => o.level).length, trailMoves: out.filter(o => o.event?.startsWith("trail")).length, details: out });
};

// ---- PROXIMITY alert ----
async function fireAlert(settings, accountKey, accountType, p, levelName, level, price, covered, levelSource) {
  const live = accountType === "live";
  const dir = String(p.side).toLowerCase() === "buy" ? "Long" : "Short";
  const color = levelName === "TAKE PROFIT" ? "#34d399" : "#f87171";
  const subject = `${live ? "🔴 LIVE " : ""}⚠️ ${levelName} NEAR — ${dir} (${accountKey})`;
  const sourceNote = levelSource === "live-orders"
    ? "Level reflects your current platform price (live order)"
    : levelSource === "live-orders+meta" ? "Level from live orders + placement record" : "Level from placement record";
  const html = `
    <div style="max-width:520px;margin:0 auto;font-family:Arial,sans-serif;background:#09090f;color:#f1f5f9;padding:22px;border-radius:12px">
      <div style="color:#fbbf24;font-weight:700;letter-spacing:2px;font-size:11px">KINGDOM IMPACT HOLDINGS</div>
      <div style="font-size:18px;font-weight:800;margin:6px 0 14px;color:${color}">Price approaching ${levelName}</div>
      <table style="width:100%;font-family:monospace;font-size:14px">
        <tr><td style="color:#7c8fa3;padding:4px 0">Account</td><td style="text-align:right">${accountKey} ${live ? "(LIVE)" : "(demo)"}</td></tr>
        <tr><td style="color:#7c8fa3;padding:4px 0">Direction</td><td style="text-align:right">${dir}</td></tr>
        <tr><td style="color:#7c8fa3;padding:4px 0">Current price</td><td style="text-align:right">${price}</td></tr>
        <tr><td style="color:#7c8fa3;padding:4px 0">${levelName}</td><td style="text-align:right;color:${color}">${level}</td></tr>
        <tr><td style="color:#7c8fa3;padding:4px 0">Progress</td><td style="text-align:right">${(covered * 100).toFixed(1)}%</td></tr>
      </table>
      <p style="color:#566070;font-size:11px;margin-top:10px">${sourceNote}</p>
    </div>`;
  await sendEmail(subject, html);
  if ((ENV.ALERT_SMS_ENABLED || "no").toLowerCase() === "yes") {
    try { await sendSMS(`${live ? "LIVE " : ""}${levelName} near: ${dir} now ${price}, level ${level} (${(covered * 100).toFixed(0)}%) [${accountKey}]`); } catch {}
  }
}

// ---- TRAILING SL move notification ----
async function fireTrailAlert(settings, accountKey, accountType, p, eventLabel, fromSL, toSL, price, targetLevel, apiResult) {
  const live = accountType === "live";
  const dir = String(p.side).toLowerCase() === "buy" ? "Long" : "Short";
  const ok = apiResult?.ok;
  const statusColor = ok ? "#34d399" : "#f87171";
  const statusText = ok ? "✅ SL updated on TradeLocker" : `⚠️ SL update failed: ${apiResult?.error || apiResult?.response?.message || "unknown error"}`;
  const subject = `${live ? "🔴 LIVE " : ""}🔒 ${eventLabel} — SL moved (${accountKey})`;
  const html = `
    <div style="max-width:520px;margin:0 auto;font-family:Arial,sans-serif;background:#09090f;color:#f1f5f9;padding:22px;border-radius:12px">
      <div style="color:#fbbf24;font-weight:700;letter-spacing:2px;font-size:11px">KINGDOM IMPACT HOLDINGS</div>
      <div style="font-size:18px;font-weight:800;margin:6px 0 14px;color:#fbbf24">🔒 ${eventLabel}</div>
      <table style="width:100%;font-family:monospace;font-size:14px">
        <tr><td style="color:#7c8fa3;padding:4px 0">Account</td><td style="text-align:right">${accountKey} ${live ? "(LIVE)" : "(demo)"}</td></tr>
        <tr><td style="color:#7c8fa3;padding:4px 0">Direction</td><td style="text-align:right">${dir}</td></tr>
        <tr><td style="color:#7c8fa3;padding:4px 0">Current price</td><td style="text-align:right">${price}</td></tr>
        <tr><td style="color:#7c8fa3;padding:4px 0">SL moved from</td><td style="text-align:right;color:#f87171">${typeof fromSL === "number" ? fromSL.toFixed(5) : fromSL}</td></tr>
        <tr><td style="color:#7c8fa3;padding:4px 0">SL moved to</td><td style="text-align:right;color:#34d399;font-weight:700">${typeof toSL === "number" ? toSL.toFixed(5) : toSL}</td></tr>
        <tr><td style="color:#7c8fa3;padding:4px 0">Target (next level)</td><td style="text-align:right">${targetLevel ?? "—"}</td></tr>
      </table>
      <div style="margin-top:12px;padding:8px 12px;border-radius:6px;background:#0f0f1a;font-size:12px;color:${statusColor}">${statusText}</div>
    </div>`;
  await sendEmail(subject, html);
  if ((ENV.ALERT_SMS_ENABLED || "no").toLowerCase() === "yes") {
    try { await sendSMS(`${live ? "LIVE " : ""}${eventLabel}: SL ${fromSL}→${toSL} [${accountKey}]`); } catch {}
  }
}

// ---- CLOSE alert ----
async function fireCloseAlert(settings, accountKey, accountType, positionId, prev, reason) {
  const live = accountType === "live";
  const dir = String(prev.side || "").toLowerCase() === "buy" ? "Long" : "Short";
  let emoji, label, color;
  if (reason === "SL") { emoji = "🔴"; label = "STOPPED OUT"; color = "#f87171"; }
  else if (reason === "TP") { emoji = "✅"; label = "TAKE PROFIT HIT"; color = "#34d399"; }
  else { emoji = "🔔"; label = "POSITION CLOSED"; color = "#fbbf24"; }
  const subject = `${live ? "🔴 LIVE " : ""}${emoji} ${label} — ${dir} (${accountKey})`;
  const html = `
    <div style="max-width:520px;margin:0 auto;font-family:Arial,sans-serif;background:#09090f;color:#f1f5f9;padding:22px;border-radius:12px">
      <div style="color:#fbbf24;font-weight:700;letter-spacing:2px;font-size:11px">KINGDOM IMPACT HOLDINGS</div>
      <div style="font-size:20px;font-weight:800;margin:6px 0 14px;color:${color}">${emoji} ${label}</div>
      <table style="width:100%;font-family:monospace;font-size:14px">
        <tr><td style="color:#7c8fa3;padding:4px 0">Account</td><td style="text-align:right">${accountKey} ${live ? "(LIVE)" : "(demo)"}</td></tr>
        <tr><td style="color:#7c8fa3;padding:4px 0">Direction</td><td style="text-align:right">${dir}</td></tr>
        <tr><td style="color:#7c8fa3;padding:4px 0">Entry</td><td style="text-align:right">${prev.openPrice ?? "—"}</td></tr>
        <tr><td style="color:#7c8fa3;padding:4px 0">Size</td><td style="text-align:right">${prev.qty ?? "—"}</td></tr>
      </table>
      <p style="color:#566070;font-size:11px;margin-top:14px">Check your platform for exact fill price and P&amp;L.</p>
    </div>`;
  await sendEmail(subject, html);
  if ((ENV.ALERT_SMS_ENABLED || "no").toLowerCase() === "yes") {
    try { await sendSMS(`${live ? "LIVE " : ""}${label}: ${dir} [${accountKey}]`); } catch {}
  }
}

// ---- PARTIAL CLOSE notification ----
async function firePartialCloseAlert(settings, accountKey, accountType, p, price, tp1, closedQty, remainQty, partialPct, apiResult) {
  const live = accountType === "live";
  const dir = String(p.side).toLowerCase() === "buy" ? "Long" : "Short";
  const ok = apiResult?.ok;
  const statusColor = ok ? "#34d399" : "#f87171";
  const statusText = ok
    ? `✅ ${(partialPct * 100).toFixed(0)}% closed at market — ${closedQty} lots filled`
    : `⚠️ Partial close failed: ${apiResult?.error ?? apiResult?.response?.message ?? "unknown error"}`;
  const subject = `${live ? "🔴 LIVE " : ""}💰 PARTIAL TP — ${(partialPct * 100).toFixed(0)}% closed at TP1 (${accountKey})`;
  const html = `
    <div style="max-width:520px;margin:0 auto;font-family:Arial,sans-serif;background:#09090f;color:#f1f5f9;padding:22px;border-radius:12px">
      <div style="color:#fbbf24;font-weight:700;letter-spacing:2px;font-size:11px">KINGDOM IMPACT HOLDINGS</div>
      <div style="font-size:18px;font-weight:800;margin:6px 0 14px;color:#34d399">💰 PARTIAL TAKE PROFIT</div>
      <table style="width:100%;font-family:monospace;font-size:14px">
        <tr><td style="color:#7c8fa3;padding:4px 0">Account</td><td style="text-align:right">${accountKey} ${live ? "(LIVE)" : "(demo)"}</td></tr>
        <tr><td style="color:#7c8fa3;padding:4px 0">Direction</td><td style="text-align:right">${dir}</td></tr>
        <tr><td style="color:#7c8fa3;padding:4px 0">TP1 level</td><td style="text-align:right;color:#34d399">${tp1}</td></tr>
        <tr><td style="color:#7c8fa3;padding:4px 0">Fill price</td><td style="text-align:right">${price}</td></tr>
        <tr><td style="color:#7c8fa3;padding:4px 0">Closed</td><td style="text-align:right;font-weight:700">${closedQty} lots (${(partialPct * 100).toFixed(0)}%)</td></tr>
        <tr><td style="color:#7c8fa3;padding:4px 0">Remaining</td><td style="text-align:right">${remainQty} lots — trailing to TP2</td></tr>
      </table>
      <div style="margin-top:12px;padding:8px 12px;border-radius:6px;background:#0f0f1a;font-size:12px;color:${statusColor}">${statusText}</div>
      <p style="color:#566070;font-size:11px;margin-top:12px">SL moved to breakeven — position protected. Remainder trailing toward TP2.</p>
    </div>`;
  await sendEmail(subject, html);
  if ((ENV.ALERT_SMS_ENABLED || "no").toLowerCase() === "yes") {
    try {
      await sendSMS(`${live ? "LIVE " : ""}PARTIAL TP: ${dir} ${closedQty} lots @ ${price} [${accountKey}] — ${remainQty} trailing`);
    } catch {}
  }
}

// Every 5 minutes (Netlify cron).
export const config = { schedule: "*/5 * * * *" };

// ---- Lot rounding (partial close qty must respect broker lot step) ----
function roundLots(qty, lotStep) {
  const step = Number(lotStep) || 0.01;
  return Math.floor(qty / step) * step;
}
