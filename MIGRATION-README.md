# KIH Pro7 — Cloudflare Workers migration

This is the Netlify → Cloudflare Workers port of the KIH multi-asset
scanner / control panel / auto-execution app. The URL scheme is unchanged
(`/.netlify/functions/<name>`) so `public/index.html` and the app's own
internal self-calls needed **zero edits**.

## What changed, file by file

- **`src/shims/env.mjs`** — replaces `process.env`. Workers has no global
  `process.env`; bindings only exist as the `env` param passed into
  `fetch(request, env, ctx)` / `scheduled(event, env, ctx)`. `setEnv(env)`
  is called at the top of both, before any other code runs.
- **`src/shims/blobs-kv-shim.mjs`** — drop-in `getStore(name)` replacement
  for `@netlify/blobs`, backed by one shared Workers KV namespace
  (binding `KIH_KV`). Netlify's separate named stores are emulated by
  prefixing every key with `"<storeName>:"`.
- **Every file that did `const { getStore } = await import("@netlify/blobs")`**
  (25 files) now does a static `import { getStore } from ".../blobs-kv-shim.mjs"`
  instead.
- **Every file that read `process.env.X`** (25 files, 128 occurrences) now
  reads `ENV.X` from the shim.
- **7 files** (`bias-watch.mjs`, `audit-log.mjs`, `lib/_macro-flow.mjs`,
  `lib/_data-feeds.mjs`, `lib/_ta.mjs`, `lib/_tradelocker.mjs`,
  `lib/_scan-core.mjs`) had `const X = ENV.Y` (or `parseInt(ENV.Y || ...)`)
  declared at **module top level**. In Workers, top-level code runs once
  at isolate startup — before `env` exists — so these would have frozen at
  `undefined`/the fallback default forever. Each is now a `CFG.X` getter
  that re-reads `ENV` on every access instead of caching a value at
  import time.
- **`lib/_filters.mjs`** — used to read `tradeFilters.json` off disk via
  `fs.readFile()`, trying 4 candidate paths because Netlify's bundler
  didn't always mirror the repo layout under `/var/task`. Workers has no
  filesystem at all, so this is now a plain static JSON import
  (`import tradeFiltersConfig from "../tradeFilters.json"`) — simpler than
  the original, not just ported.
- **`circuit-breaker.mjs`** — the "no redeploy needed" kill switch that
  called the Netlify API to flip a site env var has been neutralized to a
  no-op with an explanatory comment. Cloudflare has no equivalent
  "update one env var live" API; KV (`isCircuitOpen()`) was already the
  primary gate every execute path checks, so the breaker still halts
  trading correctly — it just no longer also mutates a dashboard env var
  as a backup signal.
- **`src/index.mjs`** (new) — the Worker entry point. Routes
  `/.netlify/functions/<name>` to the matching handler; dispatches
  `scheduled()` cron events to the right handler by exact cron-string
  match; falls through to static asset serving for everything else.

## Staged rollout: start free, upgrade later

`wrangler.toml`'s `[triggers]` block ships with 5 of the 17 cron lines
**active** (the free-tier max) and the other 12 commented out. Nothing
else changes when you upgrade — same code, same KV namespace, same
secrets, just uncomment lines and redeploy.

The 5 active on free right now:

| # | Function | Schedule | Why |
|---|----------|----------|-----|
| 1 | `monitor-positions` | every 5 min | Risk monitoring on open trades |
| 2 | `scan-london` | 06:45 UTC, Mon–Fri | Core session scan |
| 3 | `scan-ny` | 11:45 UTC, Mon–Fri | Core session scan |
| 4 | `read-draft-execute` | 13:30 UTC, Mon–Fri | Executes what the scans draft |
| 5 | `weekly-journal` | 22:00 UTC Fri | Low-load "does cron even work" check |

Everything else (`zone-watch`, `intraday-watch`, the weekend/Sunday-reopen
crypto set, `auto-journal`, `monthly-journal`,
`generate-weekly-report`, `monte-carlo-validate`) is commented out and
runs manually via the control panel or `curl` for now.

1. **Now (free):** `wrangler deploy` as-is. The 5 crons above run
   unattended; everything else you trigger manually from the control
   panel or `curl` while you verify the port behaves like the old
   Netlify site.
2. **Swap the active 5 any time:** just move which lines are commented
   in `wrangler.toml`'s `[triggers]` block — free plan allows up to 5,
   no code changes needed, just `wrangler deploy` again.
3. **When ready for the full schedule:** upgrade the account to Workers
   Paid ($5/mo) in the Cloudflare dashboard, uncomment all 17 lines,
   `wrangler deploy` again.

## Before you deploy

1. **Create the KV namespace** and paste its ID into `wrangler.toml`:
   ```
   wrangler kv namespace create kih-kv
   ```
2. **Set your secrets** (same values as your old Netlify env vars, minus
   `NETLIFY_API_TOKEN`/`NETLIFY_SITE_ID` which no longer apply):
   ```
   wrangler secret put TWELVE_DATA_KEY
   wrangler secret put ALPHA_VANTAGE_KEY
   wrangler secret put CB_RESET_TOKEN
   # ...and every other env var your old netlify.toml comments list
   ```
3. **Free plan works as shipped** — only 5 crons are active (see rollout
   section above), right at the free-tier cap. `scan-london`/`scan-ny`/
   `read-draft-execute` each make several sequential API calls per run;
   if any of them hit the free plan's 10ms CPU-time-per-invocation limit
   in practice, swap that line for a lighter function and drive the
   heavier one manually until you upgrade.
4. `npm install && npx wrangler deploy`

## Known limitations carried over from the migration notes

- **KV `list()` pagination**: the shim does a single `list()` call per
  request and does not walk the cursor for stores with >1000 keys under
  one prefix. None of this app's stores are expected to grow that large,
  but revisit if one does.
- **DST**: all cron schedules are UTC and do NOT auto-adjust for US
  Daylight Saving Time, same as the original Netlify setup. See each
  function's header comment for its summer/winter pair, and update
  `wrangler.toml`'s `[triggers]` block twice a year.

## Not yet verified

This migration was done by mechanical transformation + manual review of
every file for Netlify-specific patterns (blob store calls, `process.env`,
`fs` reads, the Netlify API kill switch). It has **not** been run against
`wrangler dev` or a live TradeLocker/broker sandbox yet. Before trusting
this with real trading, run it against demo/paper accounts first and watch
`wrangler tail` during a full scan cycle.
