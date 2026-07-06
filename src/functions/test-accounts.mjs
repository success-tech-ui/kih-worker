// ============================================================
// KIH Multi-Account Connection Test
// Visit this in a browser to check EVERY registered account
// (demo + each live account) authenticates correctly.
// NO ORDER IS EVER PLACED — auth + account-fetch only.
//
// GET /.netlify/functions/test-accounts
//   → checks every key the registry can see
// GET /.netlify/functions/test-accounts?key=GATESFX_LIVE_2
//   → checks just that one account
// ============================================================
import { authenticate, getAccount } from "./lib/_tradelocker.mjs";
import { listAccountKeys, getAccountConfig } from "./lib/_accounts.mjs";

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj, null, 2), {
    status, headers: { "Content-Type": "application/json" }
  });
}

async function checkOne(key) {
  const result = { key };
  let account;
  try {
    account = getAccountConfig(key);
    result.broker = account.broker;
    result.accountType = account.accountType;
    result.hasCredentials = true;
  } catch (e) {
    return { ...result, ok: false, failedAt: "env", error: e.message };
  }

  let token;
  try {
    token = await authenticate(account);
  } catch (e) {
    return { ...result, ok: false, failedAt: "auth", error: e.message };
  }

  try {
    const acc = await getAccount(token, account.accountType, account.accNum);
    return {
      ...result,
      ok: true,
      requestedAccNum: account.accNum || "(none — first account)",
      accountId: acc.id,
      accNum: acc.accNum,
      currency: acc.currency,
      balance: acc.balance
    };
  } catch (e) {
    return { ...result, ok: false, failedAt: "account", error: e.message };
  }
}

export default async (req) => {
  const url = new URL(req.url);
  const onlyKey = url.searchParams.get("key");

  const keys = onlyKey ? [onlyKey.toUpperCase()] : listAccountKeys();
  if (!keys.length) {
    return json({
      ok: false,
      message: "No accounts found. Set ACCOUNTS_<KEY>_EMAIL/PASSWORD/SERVER (or the legacy TRADELOCKER_* vars) in Netlify env vars.",
      accounts: []
    });
  }

  // Check accounts one at a time (not in parallel) — gentler on rate limits
  // and keeps each result clearly attributable if something times out.
  const accounts = [];
  for (const key of keys) accounts.push(await checkOne(key));

  const allOk = accounts.every(a => a.ok);
  return json({
    ok: allOk,
    message: allOk
      ? `✓ All ${accounts.length} account(s) authenticated successfully. No trades were placed.`
      : `${accounts.filter(a => a.ok).length}/${accounts.length} account(s) authenticated. See "failedAt" on the rest.`,
    accounts
  });
};
