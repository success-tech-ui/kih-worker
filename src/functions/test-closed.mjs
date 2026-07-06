// ============================================================
// KIH TradeLocker — Closed Trades Viewer (READ ONLY)
// Shows your closed-trade history in RAW form so we can map the
// column order for the journal. Places nothing, changes nothing.
// GET /.netlify/functions/test-closed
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
    const baseUrl = (ENV.TRADELOCKER_ACCOUNT_TYPE || "demo").toLowerCase() === "live"
      ? "https://live.tradelocker.com/backend-api"
      : "https://demo.tradelocker.com/backend-api";

    // Try the common history endpoints and report what each returns.
    const tries = [
      `/trade/accounts/${acc.id}/ordersHistory`,
      `/trade/accounts/${acc.id}/positionsHistory`,
      `/trade/accounts/${acc.id}/history`
    ];
    const results = {};
    for (const path of tries) {
      try {
        const res = await fetch(baseUrl + path, {
          headers: { Authorization: `Bearer ${token}`, accNum: String(acc.accNum), Accept: "application/json" }
        });
        const text = await res.text();
        let parsed; try { parsed = JSON.parse(text); } catch { parsed = { raw: text.slice(0, 300) }; }
        results[path] = { httpStatus: res.status, sample: parsed };
      } catch (e) {
        results[path] = { error: e.message };
      }
    }

    return json({
      ok: true,
      account: { accountId: acc.id, accNum: acc.accNum, balance: acc.balance },
      endpoints: results,
      note: "Paste back whichever endpoint returns your closed trades, so the columns can be mapped for the journal."
    });
  } catch (e) {
    return json({ ok: false, error: e.message }, 200);
  }
};
