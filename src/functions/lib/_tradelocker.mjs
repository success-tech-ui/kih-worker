// ============================================================
// KIH TradeLocker API Client
// Auth (JWT) + place order with SL/TP + read back the fill.
// Demo and live use different base URLs.
//
// Every exported function now takes an optional `accountKey` (e.g.
// "GATESFX_LIVE", "PLEXYTRADE_DEMO") and resolves real credentials
// via _accounts.mjs. Omit it and you get the legacy single-account
// behavior (TRADELOCKER_EMAIL/PASSWORD/SERVER/ACCOUNT_TYPE) — so
// existing callers are unaffected until you start passing account
// keys explicitly (the switcher work, next step).
//
// NOTE: TradeLocker's exact order schema can vary by broker. Some
// brokers attach SL/TP as fields on the parent order; others want
// them as separate linked orders. This client sends SL/TP as fields
// (the common case). If your broker rejects that, the /config check
// in placeOrder() logs what the account expects so you can adjust.
// ============================================================
import { getAccountConfig } from "./_accounts.mjs";
import { resizeForAccount } from "./_routing.mjs";

import { ENV } from "../../shims/env.mjs";

const CFG = {
  get API_TIMEOUT_MS() { return parseInt(ENV.TL_API_TIMEOUT_MS || "8000", 10); },
};
// Local per-point helper (mirrors _routing.mjs perPoint — avoids circular import)
function perPointFor(cls, symbol) {
  const c = String(cls || "").toLowerCase();
  if (symbol === "XAU/USD") return 100;
  if (symbol === "XAG/USD") return 5000;
  if (symbol === "WTI/USD") return 1000;
  if (c === "forex" && /JPY/.test(symbol)) return 1000;
  if (c === "forex") return 100000;
  if (c === "crypto") return 1;
  return 1;
}

function baseUrl(accountType) {
  const type = (accountType || "demo").toLowerCase();
  return type === "live"
    ? "https://live.tradelocker.com/backend-api"
    : "https://demo.tradelocker.com/backend-api";
}

// ── Timeout helper ──────────────────────────────────────────────────────────
// Wraps fetch() with an AbortController so a hung TradeLocker call never
// stalls a Netlify function until the platform's hard 10-second limit kills
// it from the outside (no useful error, no logging).

function fetchWithTimeout(url, opts = {}, timeoutMs = CFG.API_TIMEOUT_MS) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  return fetch(url, { ...opts, signal: ac.signal })
    .finally(() => clearTimeout(timer));
}

async function api(path, { method = "GET", token, accNum, body, accountType } = {}) {
  const headers = { "Content-Type": "application/json", "Accept": "application/json" };
  if (token) headers["Authorization"] = `Bearer ${token}`;
  if (accNum) headers["accNum"] = String(accNum);
  const res = await fetchWithTimeout(baseUrl(accountType) + path, {
    method, headers, body: body ? JSON.stringify(body) : undefined
  });
  const text = await res.text();
  let json; try { json = JSON.parse(text); } catch { json = { raw: text }; }
  if (!res.ok) throw new Error(`TradeLocker ${res.status} ${path}: ${text.slice(0, 200)}`);
  return json;
}

// Resolve an accountKey (string) or already-built config object into a
// config object. Every public function accepts either, for convenience.
function resolveAccount(accountOrKey) {
  if (accountOrKey && typeof accountOrKey === "object" && accountOrKey.email) return accountOrKey;
  return getAccountConfig(accountOrKey);
}

// 1. Authenticate → JWT access token
export async function authenticate(accountOrKey) {
  const account = resolveAccount(accountOrKey);
  const { email, password, server, accountType } = account;
  if (!email || !password || !server) throw new Error(`Missing TradeLocker credentials for account "${account.key}" (EMAIL/PASSWORD/SERVER)`);
  const r = await api("/auth/jwt/token", { method: "POST", body: { email, password, server }, accountType });
  if (!r.accessToken) throw new Error("TradeLocker auth returned no accessToken");
  return r.accessToken;
}

// 2. Get the first account + its number (needed in headers)
export async function getAccount(token, accountType, wantAccNum) {
  const r = await api("/auth/jwt/all-accounts", { token, accountType });
  const accounts = r.accounts || [];
  if (!accounts.length) throw new Error("No TradeLocker accounts found");
  let acc;
  if (wantAccNum != null && wantAccNum !== "") {
    // Pick the specific account when several share one email login.
    acc = accounts.find(a => String(a.accNum) === String(wantAccNum) || String(a.id) === String(wantAccNum));
    if (!acc) {
      const available = accounts.map(a => `accNum ${a.accNum} (id ${a.id})`).join(", ");
      throw new Error(`Account number "${wantAccNum}" not found under this login. Available: ${available}`);
    }
  } else {
    acc = accounts[0]; // single-account login: first is correct
  }
  return { id: acc.id, accNum: acc.accNum, currency: acc.currency, balance: acc.accountBalance };
}

// 3. Resolve a tradable instrument id for a symbol (e.g. "XAU/USD" → tradableInstrumentId)
// Data uses Twelve Data names (XAU/USD); the BROKER may use a different string
// (e.g. GatesFX gold is "XAUUSD.R"). SYMBOL_MAP translates data symbol → broker
// symbol. Override per broker with env BROKER_SYMBOL_<DATASYMBOL>, e.g.
// BROKER_SYMBOL_XAUUSD=XAUUSD.R  (slash/punctuation stripped from the env key).
const SYMBOL_MAP = {
  "XAUUSD": ENV.BROKER_SYMBOL_XAUUSD || "XAUUSD.R",
};
export async function resolveInstrument(token, accountId, accNum, symbol, accountType) {
  const r = await api(`/trade/accounts/${accountId}/instruments`, { token, accNum, accountType });
  const list = r.instruments || r.d?.instruments || [];
  // normalize: drop slashes/spaces/underscores, uppercase. Keep a second form
  // that ALSO drops a trailing broker suffix like ".R" / "-RAW" so XAU/USD,
  // XAUUSD and XAUUSD.R all match each other.
  const norm = s => String(s).replace(/[\/\s_]/g, "").toUpperCase();
  const base = s => norm(s).replace(/\.[A-Z]+$/, "").replace(/-[A-Z]+$/, "");
  // apply the broker map first (XAUUSD → XAUUSD.R), then match.
  const mapped = SYMBOL_MAP[norm(symbol)] || symbol;
  const want = norm(mapped), wantBase = base(mapped);
  const hit = list.find(i =>
       norm(i.symbol) === want || norm(i.name) === want
    || base(i.symbol) === wantBase || base(i.name) === wantBase);
  if (!hit) throw new Error(`Instrument not found for ${symbol} (tried "${mapped}"). Check the broker's exact symbol.`);
  const instrumentId = hit.tradableInstrumentId ?? hit.id;
  if (instrumentId == null) {
    // Log the raw hit so the user can see what the broker returned
    console.error(
      `[tradelocker] resolveInstrument: found a match for ${symbol} but tradableInstrumentId and id are both absent. ` +
      `Raw hit: ${JSON.stringify(hit)}`
    );
    throw new Error(
      `Instrument match found for ${symbol} but broker returned no tradableInstrumentId or id. ` +
      `Check the broker's instrument list or set BROKER_SYMBOL_${symbol.replace(/[\/\s]/g,"").toUpperCase()} env var.`
    );
  }

  // STEP 1: get the TRADE route id from the instrument LIST entry first. The
  // broker's instrument-list includes a `routes` array; the detail call REQUIRES
  // a valid routeId in the query string — calling it with routeId= (empty)
  // returns 400 Bad Request (confirmed via diag-route), which is what was
  // breaking order placement. So resolve the route BEFORE the detail call.
  let routeId = null, lotStep = null, minLot = null, allowedTypes = null, allowedTifs = null, tickSize = null;
  const listRoutes = Array.isArray(hit.routes) ? hit.routes : [];
  const listTradeRoute = listRoutes.find(r => /trade/i.test(r.type || "")) || listRoutes[0];
  routeId = listTradeRoute?.id ?? null;

  // STEP 2: now fetch detail WITH the routeId (valid request) to get lot step,
  // min lot, and allowed order types/TIFs. If it still fails, we already have
  // the routeId from the list, so orders can still be placed.
  try {
    const q = routeId != null ? `?locale=en&routeId=${routeId}` : `?locale=en`;
    const det = await api(`/trade/instruments/${instrumentId}${q}`, { token, accNum, accountId, accountType });
    const detail = det.d || det || {};
    if (routeId == null) {
      const routes = detail.routes || [];
      const tradeRoute = routes.find(r => /trade/i.test(r.type || "")) || routes[0];
      routeId = tradeRoute?.id ?? null;
    }
    // lotStep is the SIZE INCREMENT (e.g. 0.01). Do NOT confuse it with lotSize,
    // which is the CONTRACT size (e.g. 100 oz/lot) — using that as the step
    // rounds every order to 0. Read lotStep/qtyStep only.
    lotStep = Number(detail.lotStep ?? detail.qtyStep ?? detail.tradableInstrument?.lotStep ?? hit.lotStep) || null;
    minLot = Number(detail.minLot ?? detail.minQty ?? detail.tradableInstrument?.minLot ?? hit.minLot) || null;
    allowedTypes = detail.orderTypes || detail.tradableInstrument?.orderTypes || hit.orderTypes || null;
    allowedTifs = detail.timeInForces || detail.validities || detail.tradableInstrument?.timeInForces || hit.timeInForces || null;
    // tickSize: prices (SL/TP) must be a multiple of this or the broker rejects.
    // Broker returns it as an array of ranges; take the first tickSize value.
    const ts = detail.tickSize;
    if (Array.isArray(ts) && ts.length) tickSize = Number(ts[0].tickSize) || null;
    else if (typeof ts === "number") tickSize = ts;
  } catch { /* routeId from the list still lets us place the order */ }

  return { instrumentId, routeId, lotStep, minLot, allowedTypes, allowedTifs, tickSize };
}

// Round a price to the broker's tick size (e.g. 0.01) so SL/TP are accepted.
export function roundToTick(price, tickSize) {
  if (price == null || isNaN(price)) return price;
  const tick = tickSize && tickSize > 0 ? tickSize : 0.01;
  const decimals = (String(tick).split(".")[1] || "").length;
  return +(Math.round(price / tick) * tick).toFixed(decimals);
}

// Round an order size DOWN to the broker's lot step, respecting a minimum lot.
// Rounding down (not nearest) keeps risk at or below target, never above.
// If the rounded size is below the broker minimum, snap UP to the minimum
// so the trade still places (slightly more risk than target, but within 1 step).
export function roundToLotStep(size, lotStep, minLot) {
  const step = lotStep && lotStep > 0 ? lotStep : 0.01; // sensible default
  let rounded = Math.floor(size / step) * step;
  // fix floating-point dust (e.g. 0.47000000001)
  const decimals = (String(step).split(".")[1] || "").length;
  rounded = +rounded.toFixed(decimals);
  if (minLot && rounded < minLot) return +minLot.toFixed(decimals); // snap up to minimum
  return rounded;
}

// 4. Place a market order with SL/TP attached.
// TradeLocker expects qty, side, type, validity, and SL/TP as price fields.
// Returns the FULL broker response so the caller can see exactly what happened.
export async function placeOrder(token, accountId, accNum, {
  tradableInstrumentId, routeId, direction, size, stopLoss, takeProfit, price, accountType, validity, orderType
}) {
  // Guard: if instrumentId resolved to undefined (e.g. broker list returned an
  // item whose tradableInstrumentId AND id fields are both absent), fail loud
  // here rather than sending NaN to the broker and getting a cryptic 400/422.
  if (tradableInstrumentId == null || isNaN(Number(tradableInstrumentId))) {
    throw new Error(
      `Cannot place order — tradableInstrumentId is ${tradableInstrumentId}. ` +
      `The broker instrument list returned a match but had no tradableInstrumentId or id field. ` +
      `Check the broker's instrument list response or set BROKER_SYMBOL_<SYMBOL> env var.`
    );
  }
  const body = {
    qty: Number(size),
    side: direction === "Long" ? "buy" : "sell",
    type: (orderType || "market").toLowerCase(),
    // TIF the route accepts. Caller passes one chosen from the route's allowed
    // list; default IOC for market orders. Override with ORDER_VALIDITY.
    validity: (validity || ENV.ORDER_VALIDITY || "IOC").toUpperCase(),
    tradableInstrumentId: Number(tradableInstrumentId)
  };
  if (routeId != null) body.routeId = Number(routeId);
  // SL/TP: TradeLocker takes them as price-level fields on the market order.
  if (stopLoss != null && !isNaN(stopLoss)) {
    body.stopLoss = Number(stopLoss);
    body.stopLossType = "absolute";
  }
  if (takeProfit != null && !isNaN(takeProfit)) {
    body.takeProfit = Number(takeProfit);
    body.takeProfitType = "absolute";
  }
  // Capture the full response (don't throw on non-2xx — we want to SEE the error).
  // placeOrder NEVER auto-retries — a duplicate retry could double-place.
  // On a network timeout we return { ambiguous: true } so callers can
  // reconcile against actual broker positions before treating it as a failure.
  let res, text, parsed;
  try {
    res = await fetchWithTimeout(
      baseUrl(accountType) + `/trade/accounts/${accountId}/orders`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json", "Accept": "application/json",
          "Authorization": `Bearer ${token}`, "accNum": String(accNum)
        },
        body: JSON.stringify(body)
      },
      CFG.API_TIMEOUT_MS
    );
    text = await res.text();
    try { parsed = JSON.parse(text); } catch { parsed = { raw: text }; }
  } catch (err) {
    // AbortError = timeout; fetch network error = ambiguous
    // We can't know whether the order landed. Callers MUST reconcile.
    return {
      httpStatus: null,
      ok: false,
      ambiguous: true,
      ambiguousReason: err.name === "AbortError" ? `placeOrder timed out after ${CFG.API_TIMEOUT_MS}ms` : err.message,
      sentBody: body,
      response: null,
      orderId: null,
    };
  }
  return {
    httpStatus: res.status,
    ok: res.ok,
    sentBody: body,
    response: parsed,
    orderId: parsed?.orderId ?? parsed?.d?.orderId ?? parsed?.d?.orderIds?.[0] ?? null
  };
}

// 5. Read back positions to confirm the fill (price/SL/TP the broker actually set)
// TradeLocker returns positions as POSITIONAL ARRAYS, not objects:
// [posId, instrumentId, routeId, side, qty, openPrice, slOrderId, tpOrderId, ts, pnl, ...]
// Map them into named fields so the rest of the code can use them.
function mapPositionRow(row) {
  if (!Array.isArray(row)) return row; // already an object (other brokers)
  return {
    positionId: row[0],
    instrumentId: row[1],
    routeId: row[2],
    side: row[3],
    qty: parseFloat(row[4]),
    openPrice: parseFloat(row[5]),
    avgPrice: parseFloat(row[5]),
    slOrderId: row[6],
    tpOrderId: row[7],
    timestamp: Number(row[8]),
    pnl: parseFloat(row[9]),
    raw: row
  };
}

export async function getPositions(token, accountId, accNum, accountType) {
  const r = await api(`/trade/accounts/${accountId}/positions`, { token, accNum, accountType });
  const rows = r.positions || r.d?.positions || [];
  return rows.map(mapPositionRow);
}

// Current market price for an instrument (for the SL/TP proximity monitor).
// TradeLocker exposes quotes per instrument; we read the mid/last from it.
export async function getCurrentPrice(token, accountId, accNum, instrumentId, accountType) {
  const q = await getQuote(token, accountId, accNum, instrumentId, accountType);
  return q ? q.price : null;
}

// Full quote (price + bid/ask spread) for an instrument. Same endpoint as
// getCurrentPrice but keeps the spread instead of discarding it — needed to
// size a cost-aware breakeven buffer (spread is the one thing a "move SL to
// entry" plan has to clear, or the position can still close at a net loss
// even after "reaching breakeven").
// Logged at most once per cold start — avoids spamming logs on every poll
// while still surfacing the raw shape the first time getQuote() can't
// derive a spread, which is exactly the unverified assumption flagged
// pre-deploy (this function assumes the same response shape getCurrentPrice
// always parsed; this log proves or disproves that on first contact).
let _loggedMissingSpreadShape = false;

export async function getQuote(token, accountId, accNum, instrumentId, accountType) {
  const paths = [
    `/trade/accounts/${accountId}/instruments/${instrumentId}/quotes`,
    `/trade/quotes?instrumentId=${instrumentId}&routeId=`,
  ];
  for (const path of paths) {
    try {
      const r = await api(path, { token, accNum, accountType });
      const q = r.d || r.quote || r;
      // common fields: last, ask, bid, mid, or array [bid, ask]
      const last = q.last ?? q.lp ?? q.price;
      const ask = q.ask ?? (Array.isArray(q) ? q[1] : undefined);
      const bid = q.bid ?? (Array.isArray(q) ? q[0] : undefined);
      const askN = ask != null ? parseFloat(ask) : null;
      const bidN = bid != null ? parseFloat(bid) : null;
      const spread = askN != null && bidN != null ? Math.abs(askN - bidN) : null;
      if (spread == null && !_loggedMissingSpreadShape) {
        _loggedMissingSpreadShape = true;
        console.log(`[getQuote] No bid/ask spread derivable for instrument ${instrumentId} via ${path} — raw shape: ${JSON.stringify(q).slice(0, 500)}. beBuffer will fall back to the floor (BE_FLOOR_PCT) until this is resolved.`);
      }
      if (last != null) return { price: parseFloat(last), bid: bidN, ask: askN, spread };
      if (askN != null && bidN != null) return { price: (askN + bidN) / 2, bid: bidN, ask: askN, spread };
      if (askN != null) return { price: askN, bid: bidN, ask: askN, spread };
      if (bidN != null) return { price: bidN, bid: bidN, ask: askN, spread };
    } catch { /* try next */ }
  }
  return null;
}

// 6. Read CLOSED trades for the journal. TradeLocker exposes order/position
// history; the exact path varies by broker, so we try the common ones.
// NOTE: GatesFX returns OPEN positions as positional arrays (mapped in
// mapPositionRow). Closed-trade history MAY use a different column order —
// when a real closed trade is available, capture it via test-positions-style
// diagnostic and map the columns here. Until then, object-style access is kept.
export async function getClosedTrades(token, accountId, accNum, fromMs, toMs, accountType) {
  const qs = (fromMs && toMs) ? `?from=${fromMs}&to=${toMs}` : "";
  // Try the ordersHistory endpoint first, then positionsHistory as fallback.
  let rows = [];
  for (const path of [
    `/trade/accounts/${accountId}/ordersHistory${qs}`,
    `/trade/accounts/${accountId}/positionsHistory${qs}`,
    `/trade/accounts/${accountId}/history${qs}`
  ]) {
    try {
      const r = await api(path, { token, accNum, accountType });
      rows = r.ordersHistory || r.positionsHistory || r.history || r.d?.ordersHistory || r.d?.positions || r.d || [];
      if (Array.isArray(rows) && rows.length) break;
    } catch (e) { /* try next */ }
  }
  return Array.isArray(rows) ? rows : [];
}

// Build an instrumentId -> human symbol map (e.g. 4 -> "XAU/USD") so journal
// rows can show a real symbol instead of "instrument 4", independent of
// whether a meta record exists for that fill. Cheap: one list call per
// account per journal run; safe to call even if it fails (returns {}).
async function buildInstrumentSymbolMap(token, accountId, accNum, accountType) {
  const map = {};
  try {
    const r = await api(`/trade/accounts/${accountId}/instruments`, { token, accNum, accountType });
    const list = r.instruments || r.d?.instruments || [];
    for (const it of list) {
      const id = it.tradableInstrumentId ?? it.id;
      const sym = it.name || it.symbol;
      if (id != null && sym) map[id] = sym;
    }
  } catch { /* fall back to "instrument <id>" labels */ }
  return map;
}

// Map a GatesFX ordersHistory ROW (positional array) into named fields.
// Columns (from real GatesFX data):
// [0]orderId [1]instrumentId [2]routeId [3]qty [4]side [5]type [6]status
// [7]filledQty [8]avgPrice [9]price [10]? [11]validity [12]? [13]createdMs
// [14]filledMs [15]? [16]positionId [17]sl [18]slType [19]tp [20]tpType
function mapOrderHistoryRow(row) {
  if (!Array.isArray(row)) return row;
  const side = String(row[4] || "").toLowerCase();
  return {
    orderId: row[0],
    instrumentId: row[1],
    qty: parseFloat(row[3]),
    side,
    direction: side === "buy" ? "Long" : "Short",
    status: row[6],
    fillPrice: parseFloat(row[8] ?? row[9] ?? 0),
    filledMs: Number(row[14] ?? row[13] ?? 0),
    positionId: row[16],
    stopLoss: row[17] != null ? parseFloat(row[17]) : null,
    takeProfit: row[19] != null ? parseFloat(row[19]) : null,
    raw: row
  };
}

// ---- Round-trip pairing ----
// GatesFX ordersHistory gives one row per FILLED LEG, not per trade: a Long
// XAU position is a BUY fill (opens) plus a later SELL fill (closes), both
// tagged with the same positionId. To get real P&L/R/exit-type you must pair
// the legs. This groups by positionId, sorts each group by fill time, and
// treats the earliest leg as the entry and the next OPPOSITE-side leg as the
// exit. A position with only one leg in the window (still open, or whose
// other leg fell outside [fromMs, toMs]) is returned unmatched — shown in the
// journal as a flagged $0/0R row rather than dropped or guessed at.
//
// exitType is derived by comparing the exit price to the entry leg's stored
// SL/TP (with a small tolerance for slippage):
//   "tp"      exit price at/through takeProfit
//   "sl"      exit price at/through stopLoss
//   "manual"  exit price doesn't match either (manual close)
//   "unmatched" no exit leg found
function pairRoundTrips(legs, symbolMap) {
  const byPosition = {};
  for (const leg of legs) {
    const pid = leg.positionId ?? `noPos:${leg.orderId}`;
    (byPosition[pid] = byPosition[pid] || []).push(leg);
  }

  const trips = [];
  for (const [positionId, group] of Object.entries(byPosition)) {
    const sorted = [...group].sort((a, b) => a.filledMs - b.filledMs);
    const entryLeg = sorted[0];
    const exitLeg = sorted.find((l, i) => i > 0 && l.side !== entryLeg.side);

    const symbol = symbolMap[entryLeg.instrumentId] || ("instrument " + entryLeg.instrumentId);
    const direction = entryLeg.direction; // "Long" | "Short"
    const stopLoss = entryLeg.stopLoss;
    const takeProfit = entryLeg.takeProfit;
    const entryPrice = entryLeg.fillPrice;
    const entryAtMs = entryLeg.filledMs;

    if (!exitLeg) {
      // Unmatched: only one leg seen in this window. Flag it clearly rather
      // than computing a fabricated P&L.
      trips.push({
        positionId, symbol, direction, qty: entryLeg.qty,
        entry: entryPrice, exit: null, stopLoss, takeProfit,
        pnl: null, r: null, exitType: "unmatched", session: sessionForUtcHourLocal(entryAtMs),
        holdMin: null,
        entryAt: entryAtMs ? new Date(entryAtMs).toISOString() : null,
        exitAt: null,
        date: entryAtMs ? new Date(entryAtMs).toISOString().slice(0, 10) : null,
        matched: false,
        instrumentId: entryLeg.instrumentId,
      });
      continue;
    }

    const exitPrice = exitLeg.fillPrice;
    const exitAtMs = exitLeg.filledMs;

    // P&L: price delta in the direction of the trade, times qty. This is a
    // raw price-delta P&L (no per-symbol pip/contract value applied) — fine
    // for R-multiple and win/loss math; the journal also shows the broker's
    // own balance-delta P&L separately for the account-level dollar figure.
    const priceDelta = direction === "Long" ? (exitPrice - entryPrice) : (entryPrice - exitPrice);
    const pnl = +(priceDelta * (entryLeg.qty || 1)).toFixed(2);

    // R = actual move / risk distance (distance from entry to stop).
    const riskDistance = stopLoss != null ? Math.abs(entryPrice - stopLoss) : null;
    const moveDistance = direction === "Long" ? (exitPrice - entryPrice) : (entryPrice - exitPrice);
    const r = (riskDistance && riskDistance > 0) ? +(moveDistance / riskDistance).toFixed(2) : null;

    // Exit type: compare exit price to stored SL/TP with a small tolerance
    // (0.15% of entry price) to absorb slippage on the actual fill.
    const tol = Math.abs(entryPrice) * 0.0015;
    let exitType = "manual";
    if (takeProfit != null && Math.abs(exitPrice - takeProfit) <= tol) exitType = "tp";
    else if (stopLoss != null && Math.abs(exitPrice - stopLoss) <= tol) exitType = "sl";

    const holdMin = entryAtMs && exitAtMs ? Math.round((exitAtMs - entryAtMs) / 60000) : null;

    trips.push({
      positionId, symbol, direction, qty: entryLeg.qty,
      entry: entryPrice, exit: exitPrice, stopLoss, takeProfit,
      pnl, r, exitType, session: sessionForUtcHourLocal(entryAtMs),
      holdMin,
      entryAt: entryAtMs ? new Date(entryAtMs).toISOString() : null,
      exitAt: exitAtMs ? new Date(exitAtMs).toISOString() : null,
      date: exitAtMs ? new Date(exitAtMs).toISOString().slice(0, 10) : null,
      matched: true,
      instrumentId: entryLeg.instrumentId,
    });
  }
  return trips;
}

// Local copy of the session-window math (kept here too, not just in
// lib/_stats.mjs) so this file has no import-order dependency on it.
function sessionForUtcHourLocal(ms) {
  if (!ms) return "—";
  const d = new Date(ms);
  const mins = d.getUTCHours() * 60 + d.getUTCMinutes();
  if (mins >= 12 * 60 + 30 && mins < 14 * 60 + 30) return "NY Open";
  if (mins >= 12 * 60 && mins < 16 * 60) return "London/NY Overlap";
  if (mins >= 7 * 60 && mins < 12 * 60) return "London";
  if (mins >= 16 * 60 && mins < 22 * 60) return "NY";
  return "Asian";
}

// Full read of recent CLOSED ROUND-TRIPS, paired by positionId, with P&L,
// R, exit type, session, and hold time computed. Also returns current
// balance + raw legs (for backward-compat callers / balance-delta P&L).
// accountOrKey: account key string (e.g. "GATESFX_LIVE") or config object.
// Omit for the legacy default/GatesFX account.
export async function fetchClosedTrades(fromMs, toMs, accountOrKey) {
  const account = resolveAccount(accountOrKey);
  const token = await authenticate(account);
  const acc = await getAccount(token, account.accountType, account.accNum);
  const raw = await getClosedTrades(token, acc.id, acc.accNum, fromMs, toMs, account.accountType);
  const symbolMap = await buildInstrumentSymbolMap(token, acc.id, acc.accNum, account.accountType);

  const legs = raw
    .map(mapOrderHistoryRow)
    .filter(f => /fill/i.test(f.status || "")) // only filled orders
    .filter(f => !fromMs || !toMs || (f.filledMs >= fromMs && f.filledMs <= toMs));

  const trips = pairRoundTrips(legs, symbolMap);

  // Keep the legacy `fills` shape too (one row per leg) for any caller that
  // hasn't moved to round-trips yet.
  const fills = legs.map(f => ({
    symbolNorm: "ID:" + f.instrumentId,
    symbol: symbolMap[f.instrumentId] || ("instrument " + f.instrumentId),
    direction: f.direction,
    side: f.side,
    qty: f.qty,
    entry: f.fillPrice,
    fillPrice: f.fillPrice,
    stopLoss: f.stopLoss,
    takeProfit: f.takeProfit,
    closedAt: f.filledMs ? new Date(f.filledMs).toISOString() : null,
    positionId: f.positionId,
    raw: f.raw
  }));

  return { trips, fills, balance: parseFloat(acc.balance), currency: acc.currency, accountKey: account.key };
}

// Convenience: full place flow returning a normalized confirmation.
// Pass { accountKey: "GATESFX_LIVE" } (or any registered key) in the setup
// to target a specific account. Omit it and the legacy default account is
// used, so existing callers (execute.mjs, confirm-trade.mjs) keep working
// exactly as before until the account-switcher UI starts passing a key.
export async function executeTrade({ symbol, direction, size, stopLoss, takeProfit, accountKey, cls, entry, resizePerAccount, riskPct }) {
  const account = resolveAccount(accountKey);
  const token = await authenticate(account);
  const acc = await getAccount(token, account.accountType, account.accNum);

  // Auto-size from THIS account's real balance when:
  //  - resizePerAccount is set (copy/twin), OR
  //  - no explicit size was provided (the optimized prompt omits size).
  // This is proper risk management: stop sits at the technical level, and the
  // position is sized so stop distance = riskPct of the account balance.
  let finalSize = Number(size);
  const needsSize = resizePerAccount || !finalSize || isNaN(finalSize) || finalSize <= 0;
  if (needsSize) {
    const effRisk = riskPct || 1;
    finalSize = resizeForAccount({ symbol, cls, entry, stopLoss }, acc.balance, effRisk);
    if (!finalSize || finalSize <= 0) {
      return { placed: false, skipped: true, accountKey: account.key, accountType: account.accountType,
        balance: acc.balance, reason: `auto-sized to ${finalSize} (balance ${acc.balance}, risk ${effRisk}%) — nothing placed` };
    }
  }

  let instrumentId, routeId, lotStep, minLot, allowedTifs, tickSize;
  try {
    ({ instrumentId, routeId, lotStep, minLot, allowedTifs, tickSize } = await resolveInstrument(token, acc.id, acc.accNum, symbol, account.accountType));
  } catch (instrErr) {
    console.log(`[tradelocker] Instrument lookup failed for ${symbol} on ${accountKey}: ${instrErr.message}`);
    console.log(`[tradelocker] Tip: set BROKER_SYMBOL_${symbol.replace(/[\/\s]/g,"").toUpperCase()}=<broker_symbol> in Netlify env vars to map this symbol.`);
    return {
      placed: false, skipped: true,
      accountKey: account.key, accountType: account.accountType,
      reason: `Instrument not found: ${symbol} — add BROKER_SYMBOL_${symbol.replace(/[\/\s]/g,"").toUpperCase()} env var with your broker's exact symbol name (e.g. XAUUSD, GOLD, XAU/USD.r)`
    };
  }

  // Round SL/TP to the broker's tick size (e.g. 0.01 for gold) so the prices are
  // valid multiples — un-rounded values like 4154.8347 get rejected.
  stopLoss = roundToTick(stopLoss, tickSize);
  takeProfit = roundToTick(takeProfit, tickSize);

  // Round the size to the broker's lot step so the order is valid (fixes
  // "order amount is not multiple of lot step"). Rounds DOWN so risk never
  // exceeds target.
  //
  // SMALL ACCOUNT FIX: if the computed size is below the broker minimum lot,
  // instead of snapping blindly (which silently multiples risk), we back-calculate
  // the exact riskPct that produces minLot and resize properly. This means the
  // math is always honest — the lot placed is always the correct position for
  // the capital at risk, never an arbitrary multiple of it.
  const sizeBeforeRound = finalSize;
  const effectiveMinLot = minLot || 0.01;
  const effectiveLotStep = lotStep || 0.01;

  if (finalSize < effectiveMinLot && !size) {
    // Back-calculate: what riskPct would naturally produce minLot?
    // minLot = (balance * riskPct/100) / (stopDist * perPoint)
    // → riskPct = minLot * stopDist * perPoint * 100 / balance
    // perPointFor is defined at module level above
    const stopDist = Math.abs(Number(entry) - Number(stopLoss));
    const pp = perPointFor(cls, symbol);
    const trueRiskPct = (effectiveMinLot * stopDist * pp * 100) / acc.balance;
    const trueRiskDollar = effectiveMinLot * stopDist * pp;
    console.log("[sizing] Small account: computed " + sizeBeforeRound + " lots at " + riskPct + "% risk -> resizing to minLot " + effectiveMinLot + " = " + trueRiskPct.toFixed(2) + "% risk ($" + trueRiskDollar.toFixed(2) + ")");
    finalSize = effectiveMinLot;
    // Expose true risk on the result so email/confirm screen can show it
    var _trueRiskPct = +trueRiskPct.toFixed(2);
    var _trueRiskDollar = +trueRiskDollar.toFixed(2);
  } else {
    finalSize = roundToLotStep(finalSize, effectiveLotStep, effectiveMinLot);
  }

  if (!finalSize || finalSize <= 0) {
    // Only hits here if lotStep/minLot themselves are 0 or broken — genuine bad data.
    return { placed: false, skipped: true, accountKey: account.key, accountType: account.accountType,
      balance: acc.balance,
      reason: "computed size " + sizeBeforeRound + " could not be rounded to a valid lot (lot step " + (lotStep || "?") + ", min " + (minLot || "?") + ") — broker instrument data may be missing." };
  }

  // Build the list of TIFs to try, in order. Start with the route's allowed
  // list if the broker gave us one; otherwise a sensible sequence. This fixes
  // "TIF/Order type combination is forbidden" by trying valid combos until one
  // is accepted, instead of failing on a single hardcoded guess.
  const envTif = ENV.ORDER_VALIDITY ? [ENV.ORDER_VALIDITY.toUpperCase()] : [];
  const routeTifs = Array.isArray(allowedTifs) && allowedTifs.length
    ? allowedTifs.map(t => String(t).toUpperCase()) : [];
  const tifCandidates = [...new Set([...envTif, ...routeTifs, "IOC", "FOK", "GTC", "DAY"])];

  let order = null, lastReason = "";
  for (const tif of tifCandidates) {
    order = await placeOrder(token, acc.id, acc.accNum, {
      tradableInstrumentId: instrumentId, routeId, direction, size: finalSize,
      stopLoss, takeProfit, accountType: account.accountType, validity: tif
    });
    // If the network call was ambiguous (timeout/network error), stop the TIF
    // loop immediately — retrying after a timeout could double-place.
    if (order.ambiguous) break;
    const okNow = order.ok && (order.orderId != null || /success|ok/i.test(JSON.stringify(order.response)));
    if (okNow) { order._tifUsed = tif; break; }
    lastReason = order.response?.errmsg || order.response?.message || order.response?.error || JSON.stringify(order.response).slice(0, 200);
    // Only keep trying if it's specifically a TIF/type-combination rejection
    // — NOT an SL/TP-attachment session restriction (that needs the fallback
    // below, not a different TIF; every TIF would fail the same way).
    if (/\bSL\b|stop.?loss/i.test(lastReason) && /session|forbidden/i.test(lastReason)) break;
    if (!/tif|time.?in.?force|order type|combination|validity|forbidden/i.test(lastReason)) break;
  }

  // ── SL/TP-FORBIDDEN-BY-SESSION FALLBACK ───────────────────────────────────
  // Some brokers (TradeLocker among them) refuse to accept a bracket order
  // (entry + attached SL/TP in one request) during certain session states
  // (e.g. pre-market/auction/rollover), even though a plain entry order is
  // fine. Detect that specific rejection and retry as ENTRY-ONLY, then
  // attach the protective stop via modifyPositionSL() once the position
  // exists. This never silently ships an unprotected position — if the
  // stop attachment also fails, that's surfaced explicitly on the result
  // rather than swallowed.
  const slForbiddenBySession = !order?.ok && !order?.ambiguous
    && (stopLoss != null || takeProfit != null)
    && /\bSL\b|stop.?loss/i.test(lastReason) && /session|forbidden/i.test(lastReason);

  let slAttachedAfterFallback = null; // null = fallback not used; else {ok, reason}
  if (slForbiddenBySession) {
    console.log(`[tradelocker] SL/TP forbidden by trade session status — retrying entry-only, will attach stop after fill: ${lastReason}`);
    const entryTif = order?._tifUsed || tifCandidates[0];
    order = await placeOrder(token, acc.id, acc.accNum, {
      tradableInstrumentId: instrumentId, routeId, direction, size: finalSize,
      stopLoss: null, takeProfit: null, accountType: account.accountType, validity: entryTif
    });
    const entryOk = order.ok && (order.orderId != null || /success|ok/i.test(JSON.stringify(order.response)));
    if (entryOk) {
      order._tifUsed = entryTif;
      order._enteredWithoutSL = true;
      // Find the fresh position so we have a positionId to attach the stop to.
      try {
        const livePos = await getPositions(token, acc.id, acc.accNum, account.accountType);
        const match = livePos.find(p => String(p.instrumentId) === String(instrumentId));
        if (match) {
          const patch = await modifyPositionSL(account, match.positionId, stopLoss, takeProfit);
          slAttachedAfterFallback = patch.ok
            ? { ok: true }
            : { ok: false, reason: patch.response?.errmsg || patch.response?.message || patch.error || "broker rejected the follow-up stop-loss attach" };
        } else {
          slAttachedAfterFallback = { ok: false, reason: "order accepted but no matching position found to attach the stop to — check the broker manually" };
        }
      } catch (e) {
        slAttachedAfterFallback = { ok: false, reason: `stop-loss attach lookup failed: ${e.message}` };
      }
    }
    // If the entry-only retry ALSO failed, fall through — the existing
    // "Did the broker actually accept it?" check below will throw with the
    // entry-only rejection reason, which is the honest failure to report.
  }

  // ── AMBIGUOUS FILL: reconcile before treating as failure ─────────────────
  // If placeOrder timed out or had a network error we don't know whether the
  // order landed. Read live positions: if a matching position appeared, treat
  // it as accepted. If not, it's safe to report not placed.
  if (order?.ambiguous) {
    let reconciled = false;
    try {
      const livePos = await getPositions(token, acc.id, acc.accNum, account.accountType);
      const match = livePos.find(p => String(p.instrumentId) === String(instrumentId));
      if (match) {
        // Order did land — continue as if accepted
        reconciled = true;
        order = { ok: true, orderId: match.positionId, _reconciledAfterAmbiguous: true, sentBody: order.sentBody, response: match };
        console.warn(`[tradelocker] Ambiguous fill reconciled — position ${match.positionId} found after timeout`);
      }
    } catch (e) {
      console.warn(`[tradelocker] Ambiguous fill: reconciliation read failed (${e.message}) — treating as NOT placed`);
    }
    if (!reconciled) {
      const err = new Error(`placeOrder result was ambiguous (${order.ambiguousReason}) and reconciliation found no matching position — treating as NOT placed. Check broker manually before retrying.`);
      err.ambiguous = true;
      err.brokerResponse = order;
      throw err;
    }
  }

  // Did the broker actually accept it? Surface the truth instead of always "placed".
  const accepted = order.ok && (order.orderId != null || /success|ok/i.test(JSON.stringify(order.response)));
  if (!accepted) {
    const reason = order.response?.errmsg || order.response?.message
      || order.response?.error || JSON.stringify(order.response).slice(0, 300);
    const err = new Error(`TradeLocker rejected the order (HTTP ${order.httpStatus}): ${reason}`);
    err.brokerResponse = order;
    throw err;
  }

  let fill = null;
  try {
    const pos = await getPositions(token, acc.id, acc.accNum, account.accountType);
    fill = pos.find(p => String(p.instrumentId) === String(instrumentId)) || pos[0] || null;
  } catch {}

  // riskPctUsed: the risk % actually applied to this fill. Equal to the
  // requested riskPct in the normal case; equal to the back-calculated
  // trueRiskPct when the small-account minLot path was taken (size was
  // snapped up to the broker minimum, so realized risk differs from what
  // was requested). fmtFillEmail() in _notify.mjs already reads
  // result.riskPctUsed — this was previously never set, so it always fell
  // back to "—".
  const riskPctRequested = riskPct != null ? +riskPct : null;
  const riskPctUsed = typeof _trueRiskPct !== "undefined" ? _trueRiskPct : riskPctRequested;

  return {
    placed: true,
    accountKey: account.key,
    broker: account.broker,
    accountType: account.accountType,
    balance: acc.balance,
    sizePlaced: finalSize,
    riskPctRequested,
    riskPctUsed,
    ...(typeof _trueRiskPct !== "undefined" ? { _trueRiskPct, _trueRiskDollar } : {}),
    orderId: order.orderId,
    order,
    fill,
    ...(order._enteredWithoutSL ? {
      enteredWithoutSL: true,
      slAttachedAfterFallback: slAttachedAfterFallback,
      // Loud, explicit warning when the position is live but unprotected —
      // this must never get lost inside a generic "placed" success message.
      ...(slAttachedAfterFallback && !slAttachedAfterFallback.ok ? {
        warning: `Position placed WITHOUT a stop-loss — broker forbade SL/TP at entry due to trade session status, and the follow-up attach also failed (${slAttachedAfterFallback.reason}). Attach a stop manually.`
      } : {})
    } : {})
  };
}

// ---- Balance Fetch Helper (for capital preservation guardrails) ----
// Quickly authenticates and returns the current balance for a named account key.
// Used by execute.mjs to build the balanceContext before each guardrail check.
export async function getAccountBalance(accountOrKey) {
  try {
    const account = resolveAccount(accountOrKey);
    const token = await authenticate(account);
    const acc = await getAccount(token, account.accountType, account.accNum);
    return parseFloat(acc.balance);
  } catch {
    return null; // balance unavailable → guardrails skip balance checks gracefully
  }
}

// ---- Modify an open position's stop-loss (and optionally TP) ----
// TradeLocker: POST /trade/accounts/{accountId}/orders  (opposing market order)
// Partially closes an open position by placing a market order in the
// opposite direction for `closeQty` lots. TradeLocker matches it against the
// existing position by positionId, reducing it rather than opening a new one.
//
// Returns { ok, orderId, httpStatus, response, sentBody } — never throws,
// so callers (monitor-positions.mjs Phase C) can log and continue.
//
// Parameters:
//   accountOrKey  — account key string or account config object
//   positionId    — the broker's position ID (from getPositions)
//   closeQty      — lot count to close (must be ≤ current position qty)
//   side          — "buy" or "sell" (the CLOSING side, opposite to open side)
//   instrumentId  — tradableInstrumentId (from position row)
//   routeId       — routeId (from position row, may be null)
export async function closePartial(accountOrKey, { positionId, closeQty, side, instrumentId, routeId }) {
  try {
    const account = resolveAccount(accountOrKey);
    const token = await authenticate(account);
    const acc = await getAccount(token, account.accountType, account.accNum);
    const base = baseUrl(account.accountType);

    const body = {
      qty: Number(closeQty),
      side: String(side).toLowerCase(),  // "buy" to close a short, "sell" to close a long
      type: "market",
      validity: (ENV.ORDER_VALIDITY || "IOC").toUpperCase(),
      tradableInstrumentId: Number(instrumentId),
      positionId: String(positionId),    // links this fill to the existing position
    };
    if (routeId != null && !isNaN(routeId)) body.routeId = Number(routeId);

    const res = await fetchWithTimeout(
      `${base}/trade/accounts/${acc.id}/orders`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json", "Accept": "application/json",
          "Authorization": `Bearer ${token}`, "accNum": String(acc.accNum)
        },
        body: JSON.stringify(body)
      },
      CFG.API_TIMEOUT_MS
    );
    const text = await res.text();
    let parsed; try { parsed = JSON.parse(text); } catch { parsed = { raw: text }; }
    return {
      ok: res.ok,
      httpStatus: res.status,
      orderId: parsed?.orderId ?? parsed?.d?.orderId ?? parsed?.d?.orderIds?.[0] ?? null,
      response: parsed,
      sentBody: body,
    };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

// TradeLocker: PATCH /trade/accounts/{accountId}/positions/{positionId}
// Used by the trailing SL / breakeven logic in monitor-positions.mjs.
// Returns { ok, httpStatus, response } — never throws, so the monitor
// can log the failure and continue without disrupting other positions.
export async function modifyPositionSL(accountOrKey, positionId, newSL, newTP = null) {
  try {
    const account = resolveAccount(accountOrKey);
    const token = await authenticate(account);
    const acc = await getAccount(token, account.accountType, account.accNum);
    const body = {
      stopLoss: Number(newSL),
      stopLossType: "absolute"
    };
    if (newTP != null && !isNaN(newTP)) {
      body.takeProfit = Number(newTP);
      body.takeProfitType = "absolute";
    }
    const base = baseUrl(account.accountType);
    const res = await fetch(`${base}/trade/accounts/${acc.id}/positions/${positionId}`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        "Accept": "application/json",
        "Authorization": `Bearer ${token}`,
        "accNum": String(acc.accNum)
      },
      body: JSON.stringify(body)
    });
    const text = await res.text();
    let parsed; try { parsed = JSON.parse(text); } catch { parsed = { raw: text }; }
    return { ok: res.ok, httpStatus: res.status, response: parsed, sentBody: body };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}
