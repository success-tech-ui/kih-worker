// ============================================================
// env.mjs — replaces `process.env` for Cloudflare Workers.
//
// WHY THIS EXISTS:
// In Netlify Functions (Node), `process.env.X` is available globally at
// module-load time. In Cloudflare Workers, secrets/vars are only available
// as the `env` object passed into fetch(request, env, ctx) and
// scheduled(event, env, ctx) — there is no global process.env, and
// module-level top-level code runs ONCE per isolate, before any request
// has arrived, so anything computed from env at the top of a file would
// freeze at "undefined" forever.
//
// FIX: `ENV` below is a plain mutable object. setEnv() is called at the
// very start of every fetch() and scheduled() invocation (see index.mjs),
// copying the real bindings onto it. Library files that used to do
//   const TD_KEY = process.env.TWELVE_DATA_KEY;
// now do
//   import { ENV } from "../shims/env.mjs";
//   ... ENV.TWELVE_DATA_KEY ...
// which re-reads the current value on every access rather than caching a
// stale one from isolate-startup time.
//
// CONCURRENCY NOTE: Workers isolates are single-threaded but can interleave
// async work from multiple in-flight requests. setEnv() is called
// synchronously at the top of each invocation before any `await`, and all
// requests in this app use the same account-wide secrets (there's no
// per-request-different env), so this is safe here even though ENV is a
// shared module-level object.
// ============================================================

export const ENV = {};

export function setEnv(workerEnv) {
  for (const k of Object.keys(ENV)) delete ENV[k];
  Object.assign(ENV, workerEnv);
}
