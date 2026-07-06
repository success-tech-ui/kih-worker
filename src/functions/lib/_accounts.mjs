import { ENV } from "../../shims/env.mjs";

// ============================================================
// KIH Account Registry
// Lets the system address MULTIPLE broker accounts (demo + live,
// across brokers, and MULTIPLE accounts of the same type/broker)
// by name, instead of one global TRADELOCKER_* set.
//
// CREDENTIAL LOOKUP (per account key, e.g. "GATESFX_LIVE_2"):
//   1. ACCOUNTS_<KEY>_EMAIL / _PASSWORD / _SERVER   (account-specific)
//   2. falls back to ACCOUNTS_<BROKER>_EMAIL / _PASSWORD / _SERVER
//      (broker-level — use this when demo/live or multiple live
//      accounts share the same login, which TradeLocker often does)
//
// So if all your GatesFX accounts log in with the same email/password,
// set those ONCE:
//   ACCOUNTS_GATESFX_EMAIL=...
//   ACCOUNTS_GATESFX_PASSWORD=...
// then give each individual account its own SERVER (this is what
// TradeLocker uses to route to the right account) and register it
// by setting at least its SERVER var:
//   ACCOUNTS_GATESFX_DEMO_SERVER=...
//   ACCOUNTS_GATESFX_LIVE_SERVER=...
//   ACCOUNTS_GATESFX_LIVE_2_SERVER=...
//   ACCOUNTS_GATESFX_LIVE_3_SERVER=...
// If a server value is ALSO shared, set ACCOUNTS_GATESFX_SERVER once
// instead and skip the per-key SERVER vars — but then you must
// register each key some other way (an account-specific EMAIL,
// PASSWORD, or SERVER var) or it won't be discovered. Easiest: always
// set at least the per-key SERVER, even if it duplicates the broker's.
//
// accountType (demo vs live, i.e. which TradeLocker host to hit) is
// inferred from the key: if it contains "LIVE" it's live, else demo.
// broker is the first underscore-separated segment of the key.
//
// Backward compatibility: if no ACCOUNTS_* vars are set at all, the
// legacy single-account vars (TRADELOCKER_EMAIL/PASSWORD/SERVER/
// ACCOUNT_TYPE) are used under the key "DEFAULT".
//
// NEVER put real credentials in this file or in the repo. They live
// only in Netlify's Environment variables UI (Site configuration →
// Environment variables).
// ============================================================

// An account is "registered" if it has its own EMAIL, PASSWORD, or
// SERVER var (doesn't matter which — just needs to exist under its
// own key so we know the account exists, even if the actual values
// are inherited from the broker-level fallback).
const KEY_PATTERN = /^ACCOUNTS_(.+)_(EMAIL|PASSWORD|SERVER|ACCNUM)$/;

export function listAccountKeys() {
  const keys = new Set();
  for (const envKey of Object.keys(ENV)) {
    const m = envKey.match(KEY_PATTERN);
    // Count it as a real account if the key itself says DEMO or LIVE — a bare
    // broker key (e.g. "GATESFX") is just the shared-credential holder, not an
    // account. We match on EMAIL/PASSWORD/SERVER *or* ACCNUM, so accounts that
    // share broker-level credentials and are distinguished only by their
    // _ACCNUM (the recommended multi-account setup) are still discovered.
    if (m && /DEMO|LIVE/.test(m[1])) keys.add(m[1]);
  }
  const list = [...keys];
  if (!list.length && ENV.TRADELOCKER_EMAIL) list.push("DEFAULT");
  return list;
}

// Resolve one account's config by key. Throws a clear error (naming the
// exact env vars to set) if credentials are missing, rather than failing
// deep inside an API call.
export function getAccountConfig(key) {
  const k = (key || ENV.DEFAULT_ACCOUNT_KEY || "DEFAULT").toUpperCase();

  if (k === "DEFAULT") {
    const email = ENV.TRADELOCKER_EMAIL;
    const password = ENV.TRADELOCKER_PASSWORD;
    const server = ENV.TRADELOCKER_SERVER;
    if (!email || !password || !server) {
      throw new Error("Missing legacy TradeLocker credentials (TRADELOCKER_EMAIL/PASSWORD/SERVER).");
    }
    return {
      key: "DEFAULT",
      broker: "GATESFX",
      email, password, server,
      accountType: (ENV.TRADELOCKER_ACCOUNT_TYPE || "demo").toLowerCase()
    };
  }

  const broker = k.split("_")[0];
  const email = ENV[`ACCOUNTS_${k}_EMAIL`] || ENV[`ACCOUNTS_${broker}_EMAIL`];
  const password = ENV[`ACCOUNTS_${k}_PASSWORD`] || ENV[`ACCOUNTS_${broker}_PASSWORD`];
  const server = ENV[`ACCOUNTS_${k}_SERVER`] || ENV[`ACCOUNTS_${broker}_SERVER`];
  // The account NUMBER (GatesFX "Trading Platform Login") identifies WHICH account
  // when several share one email login. Without it, the system can't tell
  // LIVE from LIVE_2. Set ACCOUNTS_<KEY>_ACCNUM to the platform login number.
  const accNum = ENV[`ACCOUNTS_${k}_ACCNUM`] || null;
  if (!email || !password || !server) {
    throw new Error(
      `Missing credentials for account "${k}". Set ACCOUNTS_${k}_EMAIL/_PASSWORD/_SERVER, ` +
      `or set them once at the broker level as ACCOUNTS_${broker}_EMAIL/_PASSWORD/_SERVER.`
    );
  }
  // Classify account type by key name (case-insensitive) OR an explicit
  // ACCOUNTS_{KEY}_TYPE env var override. The override prevents a naming
  // slip from silently routing a live account through demo risk caps.
  const typeOverride = (ENV[`ACCOUNTS_${k}_TYPE`] || "").toLowerCase();
  const accountType = typeOverride === "live" ? "live"
    : typeOverride === "demo" ? "demo"
    : /live/i.test(k) ? "live" : "demo";
  return { key: k, broker, email, password, server, accountType, accNum };
}

// All accounts currently usable (for the future switcher UI / twin execution).
export function listAccounts() {
  return listAccountKeys().map(getAccountConfig);
}
