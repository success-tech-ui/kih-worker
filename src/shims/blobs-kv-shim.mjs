// ============================================================
// blobs-kv-shim.mjs — replaces @netlify/blobs on Cloudflare Workers.
//
// Every file in this project used to do:
//   const { getStore } = await import("@netlify/blobs");
//   const store = getStore("kih-trades");
//   await store.set(key, value);
//   await store.setJSON(key, obj);
//   const v = await store.get(key, { type: "json" });
//   await store.delete(key);
//   await store.list({ prefix });
//
// Cloudflare Workers KV is a single flat namespace per binding (no
// separate "named stores" like Netlify Blobs). We emulate the multiple
// named stores ("kih-trades", "kih-watchlist", "kih-settings", etc.) by
// prefixing every key with "<storeName>:" inside one shared KV namespace
// (binding: KIH_KV — see wrangler.toml).
//
// USAGE (drop-in replacement):
//   import { getStore } from "../shims/blobs-kv-shim.mjs";
//   const store = getStore("kih-trades");   // sync, no `await import(...)` needed
//
// KNOWN LIMITATION (carried over from the original migration notes):
// Cloudflare KV's list() returns at most 1000 keys per call and is
// paginated via a cursor. This shim does a single list() call and does
// NOT walk the cursor to fetch further pages. None of the stores in this
// app are expected to exceed ~1000 keys per prefix (daily/weekly logs,
// per-symbol backtest caches, etc.), but if a store ever grows past that,
// list() here will silently return only the first page. Revisit if you
// add a store that could grow unbounded.
// ============================================================

import { ENV } from "./env.mjs";

function kv() {
  const ns = ENV.KIH_KV;
  if (!ns) {
    throw new Error(
      "KIH_KV binding is missing. Check wrangler.toml [[kv_namespaces]] and that " +
        "setEnv(env) was called before this code ran."
    );
  }
  return ns;
}

function nsKey(storeName, key) {
  return `${storeName}:${key}`;
}

export function getStore(storeName) {
  const namespace = kv();

  return {
    async get(key, options = {}) {
      // Cloudflare KV natively supports { type: "text" | "json" | "arrayBuffer" | "stream" }
      const type = options.type || "text";
      return namespace.get(nsKey(storeName, key), { type });
    },

    async getWithMetadata(key, options = {}) {
      const type = options.type || "text";
      const res = await namespace.getWithMetadata(nsKey(storeName, key), { type });
      return { data: res.value, metadata: res.metadata };
    },

    async set(key, value /* string | ArrayBuffer */, _options = {}) {
      // _options.type is a Netlify-Blobs-ism (e.g. { type: "json" }) that's
      // informational only there too — callers always pass an
      // already-serialized string. We ignore it and store the value as-is.
      return namespace.put(nsKey(storeName, key), value);
    },

    async setJSON(key, obj) {
      return namespace.put(nsKey(storeName, key), JSON.stringify(obj));
    },

    async delete(key) {
      return namespace.delete(nsKey(storeName, key));
    },

    async list(options = {}) {
      const prefix = nsKey(storeName, options.prefix || "");
      const result = await namespace.list({ prefix });
      // Match @netlify/blobs' `{ blobs: [{ key }] }` shape, with the
      // store-name prefix stripped back off so callers see the same key
      // they'd have gotten from Netlify Blobs.
      const strip = `${storeName}:`;
      return {
        blobs: result.keys.map((k) => ({
          key: k.name.startsWith(strip) ? k.name.slice(strip.length) : k.name,
        })),
        cursor: result.list_complete ? undefined : result.cursor,
      };
    },
  };
}
