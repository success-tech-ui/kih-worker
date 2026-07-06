// ============================================================
// KIH TradeLocker — Test Place (DIAGNOSTIC)
// Places ONE small order on the DEMO account and returns the
// RAW TradeLocker response, so we can see exactly what the broker
// accepts or rejects. Use this to nail down GatesFX's order schema.
//
// GET /.netlify/functions/test-place?symbol=ETH/USD&dir=Short&size=0.01
// Optional: &sl=1759&tp=1707
//
// SAFETY: refuses to run unless account type is demo.
// ============================================================
import { authenticate, getAccount, resolveInstrument, placeOrder, getPositions } from "./lib/_tradelocker.mjs";

import { ENV } from "../shims/env.mjs";
function json(obj, status = 200) {
  return new Response(JSON.stringify(obj, null, 2), {
    status, headers: { "Content-Type": "application/json" }
  });
}

export default async (req) => {
  const url = new URL(req.url);
  const symbol = url.searchParams.get("symbol") || "ETH/USD";
  const dir = url.searchParams.get("dir") || "Short";
  const size = parseFloat(url.searchParams.get("size") || "0.01");
  const sl = url.searchParams.get("sl") ? parseFloat(url.searchParams.get("sl")) : null;
  const tp = url.searchParams.get("tp") ? parseFloat(url.searchParams.get("tp")) : null;

  // SAFETY: demo only
  if ((ENV.TRADELOCKER_ACCOUNT_TYPE || "demo").toLowerCase() !== "demo") {
    return json({ ok: false, message: "test-place only runs on demo. Set TRADELOCKER_ACCOUNT_TYPE=demo." }, 403);
  }

  const out = { request: { symbol, dir, size, sl, tp } };
  try {
    const token = await authenticate();
    const acc = await getAccount(token);
    const { instrumentId, routeId } = await resolveInstrument(token, acc.id, acc.accNum, symbol);
    out.account = { accountId: acc.id, accNum: acc.accNum, balance: acc.balance, instrumentId, routeId };

    // Place the order — placeOrder returns the FULL raw response.
    const order = await placeOrder(token, acc.id, acc.accNum, {
      tradableInstrumentId: instrumentId, routeId, direction: dir, size, stopLoss: sl, takeProfit: tp
    });
    out.orderResult = order; // httpStatus, ok, sentBody, response, orderId

    // Did a position appear?
    try {
      const positions = await getPositions(token, acc.id, acc.accNum);
      out.positionsNow = positions.map(p => ({
        symbol: p.symbol || p.instrument, qty: p.qty, side: p.side,
        sl: p.stopLoss, tp: p.takeProfit, open: p.openPrice || p.avgPrice
      }));
      out.positionAppeared = (out.positionsNow || []).some(p =>
        String(p.symbol || "").replace(/[\/\s_]/g, "").toUpperCase() === symbol.replace(/[\/\s_]/g, "").toUpperCase());
    } catch (e) { out.positionsError = e.message; }

    out.ok = order.ok && (order.orderId != null);
    out.verdict = out.ok
      ? (out.positionAppeared ? "✓ Order placed AND position confirmed on platform." : "Order accepted by API, but no matching position read back yet — check platform.")
      : "✗ Order NOT accepted — see orderResult.response for the broker's exact error.";
    return json(out);
  } catch (e) {
    out.ok = false;
    out.error = e.message;
    if (e.brokerResponse) out.brokerResponse = e.brokerResponse;
    return json(out, 200); // 200 so you can read the body in a browser
  }
};
