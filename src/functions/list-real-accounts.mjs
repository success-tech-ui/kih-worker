// ============================================================
// KIH — List Real Accounts (READ ONLY diagnostic)
// Shows EXACTLY what accounts TradeLocker returns under each
// configured login, so we can see how many real accounts exist
// and what their true accNum / id values are. Places nothing.
// GET /.netlify/functions/list-real-accounts
// ============================================================
import { authenticate } from "./lib/_tradelocker.mjs";
import { getAccountConfig, listAccountKeys } from "./lib/_accounts.mjs";

const BASE = (type) => (type === "live"
  ? "https://live.tradelocker.com/backend-api"
  : "https://demo.tradelocker.com/backend-api");

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj, null, 2), { status, headers: { "Content-Type": "application/json" } });
}

export default async () => {
  const keys = listAccountKeys();
  // Group by the actual login (email+type) so we only auth once per real login.
  const seen = {};
  const out = [];

  for (const key of keys) {
    let cfg;
    try { cfg = getAccountConfig(key); } catch (e) { out.push({ key, error: e.message }); continue; }
    const loginId = `${cfg.email}::${cfg.accountType}`;
    if (seen[loginId]) {
      out.push({ key, wantAccNum: cfg.accNum || "(none set)", sharesLoginWith: seen[loginId].firstKey,
        note: "Same login as " + seen[loginId].firstKey + " — see that entry for the real account list." });
      continue;
    }

    try {
      const token = await authenticate(cfg);
      const res = await fetch(BASE(cfg.accountType) + "/auth/jwt/all-accounts", {
        headers: { Authorization: `Bearer ${token}`, Accept: "application/json" }
      });
      const data = await res.json();
      const accounts = (data.accounts || []).map(a => ({
        accNum: a.accNum, id: a.id, currency: a.currency, balance: a.accountBalance, status: a.status, name: a.name
      }));
      seen[loginId] = { firstKey: key };
      out.push({
        key, email: cfg.email, accountType: cfg.accountType, wantAccNum: cfg.accNum || "(none set)",
        realAccountsUnderThisLogin: accounts,
        howMany: accounts.length,
        note: accounts.length === 1
          ? "Only ONE real account exists under this login — LIVE_2/LIVE_3 keys with the same login all map here."
          : "Multiple real accounts — set each key's ACCNUM to one of these accNum values to target it."
      });
    } catch (e) {
      out.push({ key, email: cfg.email, accountType: cfg.accountType, error: e.message });
    }
  }

  return json({
    ok: true,
    summary: "This shows the REAL accounts TradeLocker lists per login. If a live login shows only one account, you have one live account regardless of how many KEYS you configured.",
    accounts: out
  });
};
