import { getStore } from "../shims/blobs-kv-shim.mjs";

import { ENV } from "../shims/env.mjs";

const CFG = {
  get TD_KEY() { return ENV.TWELVE_DATA_KEY; },
};
// ============================================================
// KIH Bias Watch — read-only watchlist cross-check.
//
// For each saved watchlist symbol, shows:
//   - KIH's own live confluence bias + score (from the SAME engine
//     execute.mjs/confirm-trade.mjs use to gate real trades)
//   - An INDEPENDENT external read, via Twelve Data's /recommendations
//     endpoint (analyst consensus: Strong Buy / Buy / Hold / Sell /
//     Strong Sell), where available for the symbol's asset class
//   - An agreement flag: do the two sources point the same direction?
//
// PURPOSE: this is a second opinion to look at BEFORE drafting a trade,
// not another gate wired into execution. It never blocks anything — it's
// informational only, same spirit as the deep-analysis report but
// cross-referenced against a source outside KIH's own logic.
//
// WHY TWELVE DATA AND NOT TRADINGVIEW/INVESTING.COM SCRAPING:
// Neither TradingView nor Investing.com offers a public data API —
// TradingView has confirmed no public API for indicator/rating data,
// and scraping either site is unreliable (page structure changes
// without notice, both actively rate-limit/challenge bots) and may
// run against their terms of use. Twelve Data — the same provider
// already used for candles throughout this codebase — exposes analyst
// recommendation consensus through a real, documented, authenticated
// endpoint. Reusing it means no new vendor, no new key, no scraping risk.
//
// COVERAGE CAVEAT: analyst recommendations are an equity-coverage
// product. They will typically return data for stocks/ETFs/indices
// (AAPL, SPY, QQQ, etc.) and will likely be EMPTY for forex, crypto,
// and commodities pairs (XAU/USD, EUR/USD, BTC/USD). That's expected,
// not a bug — the page shows "no external rating available" rather
// than erroring when this happens.
// ============================================================


// ---- Twelve Data analyst recommendation consensus ----
// Returns { available, rating, counts } or { available: false, reason, code }.
//
// Twelve Data's documented error codes (https://twelvedata.com/docs#errors):
//   400 bad params · 401 bad key · 403 plan doesn't include this endpoint
//   404 no data for this symbol · 429 rate limited · 500 server error
// 403 and 404 mean very different things and must NOT be collapsed into
// one generic "unavailable" message — 403 means your plan can't use this
// endpoint at all (every symbol will 403, not just unsupported asset
// classes), while 404/empty-trend means this specific symbol has no
// analyst coverage, which IS expected for forex/crypto/commodities.
async function getExternalRecommendation(symbol) {
  if (!CFG.TD_KEY) return { available: false, reason: "TWELVE_DATA_KEY not set", code: null };
  try {
    const r = await fetch(`https://api.twelvedata.com/recommendations?symbol=${encodeURIComponent(symbol)}&apikey=${CFG.TD_KEY}`);
    const d = await r.json().catch(() => null);

    if (r.status === 403) {
      return {
        available: false,
        code: 403,
        reason: "plan does not include the recommendations endpoint — upgrade required (this will fail for every symbol, not just this one)"
      };
    }
    if (r.status === 401) {
      return { available: false, code: 401, reason: "Twelve Data API key invalid or missing permissions" };
    }
    if (r.status === 429) {
      return { available: false, code: 429, reason: "rate limited — try again shortly" };
    }
    if (!r.ok || d?.status === "error") {
      // 404 and other "no data for this symbol" cases land here — this is
      // the expected, benign case for forex/crypto/commodity pairs.
      return { available: false, code: r.status, reason: d?.message || `no analyst coverage for ${symbol}` };
    }

    const trend = d?.trends?.["1m"] || d?.trends?.current || null;
    if (!trend) return { available: false, code: r.status, reason: "no recommendation data returned" };
    return {
      available: true,
      rating: trend.rating || classifyFromCounts(trend),
      counts: {
        strongBuy: Number(trend.strong_buy ?? 0),
        buy: Number(trend.buy ?? 0),
        hold: Number(trend.hold ?? 0),
        sell: Number(trend.sell ?? 0),
        strongSell: Number(trend.strong_sell ?? 0)
      }
    };
  } catch (e) {
    return { available: false, code: null, reason: e.message };
  }
}

function classifyFromCounts(t) {
  const bull = Number(t.strong_buy ?? 0) + Number(t.buy ?? 0);
  const bear = Number(t.strong_sell ?? 0) + Number(t.sell ?? 0);
  if (bull === 0 && bear === 0) return "Hold";
  if (bull > bear * 1.5) return "Buy";
  if (bear > bull * 1.5) return "Sell";
  return "Hold";
}

// Map an external rating string to the same Long/Short/Neutral vocabulary
// KIH's own confluence engine uses, so the two can be compared directly.
function ratingToDirection(rating) {
  const r = String(rating || "").toLowerCase();
  if (r.includes("strong buy") || r === "buy") return "Long";
  if (r.includes("strong sell") || r === "sell") return "Short";
  return "Neutral";
}

export default async (req) => {
  try {
    const { DEFAULT_WATCHLIST, ASSET_LOOKUP } = await import("./lib/_assets.mjs");
    const { analyzeSymbol } = await import("./lib/_ta.mjs");
    const { scoreConfluence } = await import("./lib/_confluence.mjs");

    const store = getStore("kih-watchlist");
    let watchlist;
    try {
      const saved = await store.get("selected", { type: "json" });
      watchlist = Array.isArray(saved) && saved.length ? saved : DEFAULT_WATCHLIST;
    } catch {
      watchlist = DEFAULT_WATCHLIST;
    }

    const url = new URL(req.url);
    const limit = Math.min(parseInt(url.searchParams.get("limit") || "20", 10), 20);
    const symbols = watchlist.slice(0, limit);

    // ---- PLAN-LEVEL PROBE ----
    // A 403 on /recommendations means the API key's plan doesn't include
    // this endpoint AT ALL — it will fail identically for every symbol,
    // not just unsupported asset classes. Test once before deciding
    // whether to even attempt per-symbol calls. If blocked, the external
    // column is skipped entirely for this run — KIH's own live bias still
    // populates normally, this just stays a KIH-only view until the key
    // has access (no code change needed on your end when that happens —
    // the probe will pass and external ratings switch back on automatically).
    const probeSymbol = symbols.find(s => ASSET_LOOKUP[s]?.cls === "Stocks") || "AAPL";
    const probe = await getExternalRecommendation(probeSymbol);
    const planBlocked = probe.code === 403;

    const rows = await Promise.all(symbols.map(async (symbol) => {
      const meta = ASSET_LOOKUP[symbol] || { name: symbol, cls: "Unknown" };
      const row = { symbol, name: meta.name, cls: meta.cls };

      // KIH's own live bias — same engine that gates real execution.
      // This is the part of the page that's always live, plan or no plan.
      try {
        const analysis = await analyzeSymbol(symbol, {});
        analysis.cls = analysis.cls || meta.cls;
        const confluence = scoreConfluence(analysis);
        row.kih = {
          bias: confluence?.bias || "Neutral",
          score: confluence?.score ?? null,
          actionability: confluence?.actionability || null
        };
      } catch (e) {
        row.kih = { error: e.message };
      }

      // Independent external read — only attempted if the plan probe
      // showed the endpoint is actually usable. No point spending API
      // calls per symbol on something already known to fail identically.
      if (planBlocked) {
        row.external = { available: false, code: 403, skippedReason: "plan-blocked, not attempted" };
        row.agreement = "n/a";
        return row;
      }

      row.external = (symbol === probeSymbol) ? probe : await getExternalRecommendation(symbol);

      // Agreement check — only meaningful if both sides produced a bias.
      if (row.kih?.bias && row.external?.available) {
        const extDir = ratingToDirection(row.external.rating);
        if (extDir === "Neutral" || row.kih.bias === "Neutral") {
          row.agreement = "n/a";
        } else {
          row.agreement = (extDir === row.kih.bias) ? "agree" : "disagree";
        }
      } else {
        row.agreement = "n/a";
      }

      return row;
    }));

    // Disagreements first — that's the case most worth a second look.
    // (No-op sort order when plan-blocked, since every row is "n/a".)
    rows.sort((a, b) => {
      const rank = { disagree: 0, agree: 1, "n/a": 2 };
      return (rank[a.agreement] ?? 2) - (rank[b.agreement] ?? 2);
    });

    return Response.json({
      ok: true,
      generatedAt: new Date().toISOString(),
      planBlocked,
      planBlockedReason: planBlocked ? probe.reason : null,
      note: planBlocked
        ? "External ratings unavailable on this Twelve Data plan — showing KIH's own live bias only. This does not gate execution."
        : "Informational only — this does not gate execution. KIH bias is computed live from the same engine execute.mjs/confirm-trade.mjs use. External rating is Twelve Data's analyst consensus and is commonly unavailable for forex/crypto/commodities.",
      rows
    });
  } catch (e) {
    return Response.json({ ok: false, error: e.message }, { status: 500 });
  }
};
