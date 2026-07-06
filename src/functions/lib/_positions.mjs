import { getStore as getStoreRaw } from "../../shims/blobs-kv-shim.mjs";

// ============================================================
// KIH Position Context Manager
// Tracks open positions so the scanner NEVER resurfaces a symbol
// you're already in as a "fresh opportunity." Also stores
// closed trade history for the backtesting / training engine.
//
// Data stored in Netlify Blobs under "kih-trades":
//   open-positions   → array of OpenPosition
//   trade-history    → array of ClosedTrade (rolling, last 500)
//
// Usage (in deep-analysis / filters):
//   import { loadPositions, hasOpenPosition, addPosition,
//            closePosition, getTradeHistory } from "./_positions.mjs";
// ============================================================

async function getStore() {
  return getStoreRaw("kih-trades");
}

// ---------- TYPES (JSDoc shape reference) ----------
/**
 * @typedef {Object} OpenPosition
 * @property {string}  symbol         e.g. "XAU/USD"
 * @property {string}  direction      "Long" | "Short"
 * @property {number}  entry          entry price
 * @property {number}  stop           stop-loss price
 * @property {number}  tp1            take-profit 1
 * @property {number}  tp2            take-profit 2
 * @property {number}  size           lots / units / shares
 * @property {number}  account        account size at trade open
 * @property {number}  riskPct        % of account risked
 * @property {string}  openedAt       ISO timestamp
 * @property {string}  grade          "A+" | "A" | "B+" | "B"
 * @property {number}  confluenceScore 0-100
 * @property {string}  session        "London" | "NY" | "Asian" | "Weekend"
 * @property {string[]} reasons       confluence reasons at entry
 * @property {string}  id             unique id (symbol+timestamp)
 */

/**
 * @typedef {Object} ClosedTrade
 * @property {string}  id
 * @property {string}  symbol
 * @property {string}  direction
 * @property {number}  entry
 * @property {number}  exit
 * @property {number}  stop
 * @property {number}  tp1
 * @property {number}  tp2
 * @property {number}  size
 * @property {number}  pnl            dollar P&L
 * @property {number}  pnlR           in units of R (1R = 1x risk)
 * @property {string}  outcome        "tp1" | "tp2" | "stop" | "manual"
 * @property {string}  openedAt
 * @property {string}  closedAt
 * @property {string}  grade
 * @property {number}  confluenceScore
 * @property {string}  session
 * @property {string[]} orderFlowSignals    which order-flow signals fired (OB/FVG/sweep etc)
 * @property {string}  notes
 */

// ---------- READ ----------

export async function loadPositions() {
  try {
    const store = await getStore();
    const raw = await store.get("open-positions", { type: "json" });
    return Array.isArray(raw) ? raw : [];
  } catch {
    return [];
  }
}

export async function getTradeHistory(limit = 200) {
  try {
    const store = await getStore();
    const raw = await store.get("trade-history", { type: "json" });
    const all = Array.isArray(raw) ? raw : [];
    return limit ? all.slice(-limit) : all;
  } catch {
    return [];
  }
}

// ---------- POSITION CHECK (used by filter engine) ----------

export function hasOpenPosition(positions, symbol) {
  return positions.some(p => p.symbol === symbol);
}

export function getOpenPosition(positions, symbol) {
  return positions.find(p => p.symbol === symbol) || null;
}

// Returns a filter verdict object compatible with _filters.mjs style
export function positionContextFilter(positions, symbol, direction) {
  const existing = getOpenPosition(positions, symbol);
  if (!existing) {
    return { name: "Position Context", group: "Portfolio", enabled: true, passed: true,
      reason: `No open position in ${symbol} — fresh opportunity` };
  }
  if (existing.direction === direction) {
    return { name: "Position Context", group: "Portfolio", enabled: true, passed: false, fatal: true,
      actual: `${existing.direction} since ${existing.openedAt}`,
      reason: `Already ${existing.direction} ${symbol} at ${existing.entry} — suppressing duplicate signal`,
      existingPosition: existing };
  }
  // Opposite direction — potential flip / hedging alert
  return { name: "Position Context", group: "Portfolio", enabled: true, passed: false, fatal: false,
    actual: `${existing.direction} since ${existing.openedAt}`,
    reason: `Opposite signal: already ${existing.direction} ${symbol}. Consider closing existing before taking opposite side.`,
    existingPosition: existing,
    flipSignal: true };
}

// ---------- WRITE ----------

export async function addPosition(positionData) {
  const store = await getStore();
  const positions = await loadPositions();
  const id = `${positionData.symbol.replace(/\//g, "-")}_${Date.now()}`;
  const pos = {
    id,
    openedAt: new Date().toISOString(),
    ...positionData
  };
  // Upsert: if already open, update it
  const idx = positions.findIndex(p => p.symbol === positionData.symbol);
  if (idx >= 0) positions[idx] = pos;
  else positions.push(pos);
  await store.setJSON("open-positions", positions);
  return pos;
}

export async function closePosition(symbol, exitData) {
  const store = await getStore();
  const positions = await loadPositions();
  const idx = positions.findIndex(p => p.symbol === symbol);
  if (idx < 0) return { error: `No open position found for ${symbol}` };

  const openPos = positions[idx];
  positions.splice(idx, 1);
  await store.setJSON("open-positions", positions);

  // Build closed trade record
  const entry = openPos.entry;
  const exit = exitData.price;
  const spec = contractSpecSimple(symbol, openPos.cls);
  const direction = openPos.direction === "Long" ? 1 : -1;
  const pnl = direction * (exit - entry) * spec.perPoint * openPos.size;
  const risk = Math.abs(entry - openPos.stop) * spec.perPoint * openPos.size;
  const pnlR = risk > 0 ? pnl / risk : 0;

  const closed = {
    id: openPos.id,
    symbol: openPos.symbol,
    direction: openPos.direction,
    entry,
    exit: +exit.toFixed(5),
    stop: openPos.stop,
    tp1: openPos.tp1,
    tp2: openPos.tp2,
    size: openPos.size,
    cls: openPos.cls,
    pnl: +pnl.toFixed(2),
    pnlR: +pnlR.toFixed(2),
    outcome: exitData.outcome || "manual",
    openedAt: openPos.openedAt,
    closedAt: new Date().toISOString(),
    grade: openPos.grade || null,
    confluenceScore: openPos.confluenceScore || null,
    session: openPos.session || null,
    orderFlowSignals: openPos.orderFlowSignals || [],
    htfAligned: openPos.htfAligned || null,
    notes: exitData.notes || ""
  };

  // Append to trade history (cap at 500)
  let history = await getTradeHistory(999);
  history.push(closed);
  if (history.length > 500) history = history.slice(-500);
  await store.setJSON("trade-history", history);

  return { closed, remainingPositions: positions };
}

function contractSpecSimple(symbol, cls) {
  if (symbol === "XAU/USD") return { perPoint: 100 };
  if (symbol === "XAG/USD") return { perPoint: 5000 };
  if (cls === "Forex") return { perPoint: 100000 };
  if (cls === "Crypto") return { perPoint: 1 };
  return { perPoint: 1 };
}

// ---------- HTTP HANDLER for position management endpoints ----------
export default async function handler(req) {
  const url = new URL(req.url);
  const action = url.searchParams.get("action") || (req.method === "POST" ? "add" : "list");

  try {
    if (action === "list") {
      const positions = await loadPositions();
      return Response.json({ ok: true, positions, count: positions.length });
    }

    if (action === "add") {
      const body = await req.json();
      const pos = await addPosition(body);
      return Response.json({ ok: true, position: pos });
    }

    if (action === "close") {
      const body = await req.json();
      const result = await closePosition(body.symbol, body);
      return Response.json({ ok: true, ...result });
    }

    if (action === "history") {
      const limit = parseInt(url.searchParams.get("limit") || "100");
      const history = await getTradeHistory(limit);
      return Response.json({ ok: true, trades: history, count: history.length });
    }

    return Response.json({ error: "Unknown action. Use: list, add, close, history" }, { status: 400 });
  } catch (e) {
    return Response.json({ ok: false, error: e.message }, { status: 500 });
  }
}
