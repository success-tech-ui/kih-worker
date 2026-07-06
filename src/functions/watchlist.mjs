// ============================================================
// Watchlist API — GET returns the saved watchlist, POST saves it.
// Backed by Netlify Blobs so the control panel and the scheduled
// scanner share one source of truth. No database needed.
// ============================================================
import { DEFAULT_WATCHLIST, ASSET_LOOKUP } from "./lib/_assets.mjs";

import { getStore } from "../shims/blobs-kv-shim.mjs";
const STORE = "kih-watchlist";
const KEY = "selected";

export default async (req) => {
  const store = getStore(STORE);

  if (req.method === "GET") {
    let list;
    try {
      const saved = await store.get(KEY, { type: "json" });
      list = Array.isArray(saved) && saved.length ? saved : DEFAULT_WATCHLIST;
    } catch {
      list = DEFAULT_WATCHLIST;
    }
    return Response.json({ watchlist: list });
  }

  if (req.method === "POST") {
    try {
      const body = await req.json();
      let list = Array.isArray(body.watchlist) ? body.watchlist : [];
      // keep only valid known symbols, dedupe, cap at 20
      list = [...new Set(list.filter(s => ASSET_LOOKUP[s]))].slice(0, 20);
      if (!list.length) list = DEFAULT_WATCHLIST;
      await store.setJSON(KEY, list);
      return Response.json({ ok: true, watchlist: list });
    } catch (e) {
      return Response.json({ ok: false, error: e.message }, { status: 400 });
    }
  }

  return new Response("Method not allowed", { status: 405 });
};
