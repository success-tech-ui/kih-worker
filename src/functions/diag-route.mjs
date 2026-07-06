// Route diagnostic — hang-proof. Reports at each step so we see where it stalls.
// Usage: /.netlify/functions/diag-route?symbol=XAU/USD&account=GATESFX_DEMO
import { authenticate, getAccount } from "./lib/_tradelocker.mjs";
import { getAccountConfig } from "./lib/_accounts.mjs";

import { ENV } from "../shims/env.mjs";
function baseUrlFor(type) {
  return (type || "demo").toLowerCase() === "live"
    ? "https://live.tradelocker.com/backend-api"
    : "https://demo.tradelocker.com/backend-api";
}
function authH(token, accNum) {
  return { "Authorization": `Bearer ${token}`, "accNum": String(accNum), "Accept": "application/json" };
}
function json(obj) {
  return new Response(JSON.stringify(obj, null, 2), { status: 200, headers: { "Content-Type": "application/json" } });
}
// fetch with a hard timeout so it can NEVER hang the function
async function tfetch(url, opts = {}, ms = 8000) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms);
  try {
    const r = await fetch(url, { ...opts, signal: ctrl.signal });
    const text = await r.text();
    let body; try { body = JSON.parse(text); } catch { body = text.slice(0, 400); }
    return { status: r.status, body };
  } catch (e) {
    return { status: 0, body: `fetch failed/timed out: ${e.message}` };
  } finally { clearTimeout(t); }
}

export default async (req) => {
  const steps = [];
  try {
    const url = new URL(req.url);
    const symbol = url.searchParams.get("symbol") || "XAU/USD";
    const key = url.searchParams.get("account") || ENV.DEFAULT_ACCOUNT_KEY || "GATESFX_DEMO";
    steps.push(`params: symbol=${symbol} account=${key}`);

    const account = getAccountConfig(key);
    steps.push(`account resolved: type=${account.accountType} accNum=${account.accNum} server=${account.server}`);

    let token;
    try { token = await authenticate(account); steps.push(`auth: ok (token ${token ? "received" : "MISSING"})`); }
    catch (e) { return json({ ok: false, failedAt: "authenticate", error: e.message, steps }); }

    let acc;
    try { acc = await getAccount(token, account.accountType, account.accNum); steps.push(`getAccount: ok id=${acc.id} accNum=${acc.accNum}`); }
    catch (e) { return json({ ok: false, failedAt: "getAccount", error: e.message, steps }); }

    const base = baseUrlFor(account.accountType);
    const instRes = await tfetch(base + `/trade/accounts/${acc.id}/instruments`, { headers: authH(token, acc.accNum) });
    steps.push(`instruments fetch: status=${instRes.status}`);
    if (instRes.status !== 200) return json({ ok: false, failedAt: "instruments-list", instRes, steps });

    const instruments = instRes.body.instruments || instRes.body.d?.instruments || [];
    steps.push(`instruments count: ${instruments.length}`);
    const norm = s => String(s).replace(/[\/\s_]/g, "").toUpperCase();
    const baseName = s => norm(s).replace(/\.[A-Z]+$/, "");
    const want = baseName(ENV.BROKER_SYMBOL_XAUUSD || symbol);
    const hit = instruments.find(i => baseName(i.symbol) === want || baseName(i.name) === want)
      || instruments.find(i => norm(i.symbol || i.name).includes("XAU"));
    if (!hit) return json({ ok: false, failedAt: "match-symbol", want, sampleSymbols: instruments.slice(0, 25).map(i => i.symbol || i.name), steps });

    const instrumentId = hit.tradableInstrumentId ?? hit.id;
    steps.push(`matched: ${hit.symbol || hit.name} id=${instrumentId}`);

    const tradeRoute = (hit.routes||[]).find(r=>/trade/i.test(r.type||""))||(hit.routes||[])[0];
    const rid = tradeRoute?.id;
    const detRes = await tfetch(base + `/trade/instruments/${instrumentId}?locale=en&routeId=${rid||""}`, { headers: authH(token, acc.accNum) });
    steps.push(`detail fetch: status=${detRes.status}`);
    const detail = (detRes.body && (detRes.body.d || detRes.body)) || {};

    return json({
      ok: true,
      symbol, brokerSymbol: hit.symbol || hit.name, instrumentId,
      orderTypes: detail.orderTypes || detail.tradableInstrument?.orderTypes || hit.orderTypes || "NOT-IN-PAYLOAD",
      timeInForces: detail.timeInForces || detail.validities || detail.tradableInstrument?.timeInForces || hit.timeInForces || "NOT-IN-PAYLOAD",
      routes: (detail.routes || hit.routes || []).map(rt => ({ id: rt.id, type: rt.type, name: rt.name })),
      lotSize: detail.lotSize ?? detail.lotStep ?? hit.lotSize,
      minLot: detail.minLot ?? detail.minQty ?? hit.minLot,
      _rawDetailKeys: Object.keys(detail),
      _rawDetail: detail,
      steps
    });
  } catch (e) {
    return json({ ok: false, failedAt: "unexpected", error: e.message, stack: (e.stack || "").split("\n").slice(0, 4), steps });
  }
};
