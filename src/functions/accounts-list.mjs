// ============================================================
// KIH Accounts List (for the control panel switcher)
// Returns the registered account keys + their type, so the UI
// can show a dropdown of which account manual actions target.
// Does NOT authenticate or hit the broker — just reads the registry.
// GET /.netlify/functions/accounts-list
// ============================================================
import { listAccountKeys, getAccountConfig } from "./lib/_accounts.mjs";

import { ENV } from "../shims/env.mjs";
export default async () => {
  const keys = listAccountKeys();
  const accounts = keys.map(k => {
    let ok = true, accNum = null;
    try { const c = getAccountConfig(k); accNum = c.accNum; } catch { ok = false; }
    return { key: k, accountType: /LIVE/i.test(k) ? "live" : "demo", configured: ok, accNum };
  }).filter(a => a.configured);
  const def = ENV.DEFAULT_ACCOUNT_KEY || (accounts.find(a => a.accountType === "demo")?.key) || accounts[0]?.key || null;
  return new Response(JSON.stringify({ ok: true, defaultKey: def, accounts }, null, 2),
    { headers: { "Content-Type": "application/json" } });
};
