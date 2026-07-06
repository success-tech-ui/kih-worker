// ============================================================
// KIH TradeLocker — Positions Viewer (READ ONLY)
// Shows your current open positions in their RAW form, so we can
// map the fields correctly for fill confirmations. Places nothing.
// GET /.netlify/functions/test-positions
// ============================================================
import { authenticate, getAccount } from "./lib/_tradelocker.mjs";

import { ENV } from "../shims/env.mjs";
function json(obj, status = 200) {
  return new Response(JSON.stringify(obj, null, 2), {
    status, headers: { "Content-Type": "application/json" }
  });
}

export default async (req) => {
  try {
    const token = await authenticate();
    const acc = await getAccount(token);

    // Hit positions directly and return the RAW payload so we see the real shape.
    const baseUrl = (ENV.TRADELOCKER_ACCOUNT_TYPE || "demo").toLowerCase() === "live"
      ? "https://live.tradelocker.com/backend-api"
      : "https://demo.tradelocker.com/backend-api";
    const res = await fetch(`${baseUrl}/trade/accounts/${acc.id}/positions`, {
      headers: { Authorization: `Bearer ${token}`, accNum: String(acc.accNum), Accept: "application/json" }
    });
    const text = await res.text();
    let parsed; try { parsed = JSON.parse(text); } catch { parsed = { raw: text }; }

    return json({
      ok: true,
      account: { accountId: acc.id, accNum: acc.accNum, balance: acc.balance },
      httpStatus: res.status,
      rawPositions: parsed,
      note: "This is the exact shape TradeLocker returns. Paste it back to map fill fields."
    });
  } catch (e) {
    return json({ ok: false, error: e.message }, 200);
  }
};
