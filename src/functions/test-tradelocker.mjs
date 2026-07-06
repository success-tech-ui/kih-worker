// ============================================================
// KIH TradeLocker Connection Test
// Visit this in a browser to check each step of the GatesFX
// connection IN ISOLATION — no order is placed.
// Tells you exactly which step works and which fails:
//   1. auth (login)  2. account fetch  3. instrument lookup
// GET /.netlify/functions/test-tradelocker?symbol=ETH/USD
// ============================================================
import { authenticate, getAccount, resolveInstrument } from "./lib/_tradelocker.mjs";

import { ENV } from "../shims/env.mjs";
function json(obj, status = 200) {
  return new Response(JSON.stringify(obj, null, 2), {
    status, headers: { "Content-Type": "application/json" }
  });
}

export default async (req) => {
  const url = new URL(req.url);
  const symbol = url.searchParams.get("symbol") || "ETH/USD";
  const steps = {};

  // env presence (without leaking secrets)
  steps.env = {
    accountType: ENV.TRADELOCKER_ACCOUNT_TYPE || "demo (default)",
    hasEmail: !!ENV.TRADELOCKER_EMAIL,
    hasPassword: !!ENV.TRADELOCKER_PASSWORD,
    hasServer: !!ENV.TRADELOCKER_SERVER,
    server: ENV.TRADELOCKER_SERVER || "(not set)"
  };
  if (!steps.env.hasEmail || !steps.env.hasPassword || !steps.env.hasServer) {
    return json({ ok: false, failedAt: "env", message: "Missing TradeLocker credentials in Netlify env vars.", steps });
  }

  // 1. AUTH
  let token;
  try {
    token = await authenticate();
    steps.auth = { ok: true, message: "Logged in — JWT received." };
  } catch (e) {
    steps.auth = { ok: false, error: e.message };
    return json({ ok: false, failedAt: "auth", message: "Login to GatesFX failed. Check email/password/server.", steps });
  }

  // 2. ACCOUNT
  let acc;
  try {
    acc = await getAccount(token);
    steps.account = { ok: true, accountId: acc.id, accNum: acc.accNum, currency: acc.currency, balance: acc.balance };
  } catch (e) {
    steps.account = { ok: false, error: e.message };
    return json({ ok: false, failedAt: "account", message: "Logged in but couldn't fetch account.", steps });
  }

  // 3. INSTRUMENT LOOKUP (the common failure — broker may name it differently)
  try {
    const { instrumentId, routeId } = await resolveInstrument(token, acc.id, acc.accNum, symbol);
    steps.instrument = { ok: true, symbol, tradableInstrumentId: instrumentId, routeId, message: `Found ${symbol} on this account.` };
  } catch (e) {
    steps.instrument = { ok: false, symbol, error: e.message,
      hint: "GatesFX may name this instrument differently (e.g. ETHUSD, ETH.USD). Tell me the exact name from your platform's market watch." };
    return json({ ok: false, failedAt: "instrument", message: `Connected to account, but couldn't find ${symbol}.`, steps });
  }

  return json({
    ok: true,
    message: "✓ Full connection to GatesFX works: login, account, and instrument lookup all succeeded. The system can reach your demo account.",
    steps
  });
};
