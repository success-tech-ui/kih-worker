// ============================================================
// KIH Confluence Board — on-demand
// Thin wrapper over deep-analysis's TA engine: runs (or reuses cached)
// real multi-timeframe analysis, then returns just the scored verdict per
// symbol — score, bias, actionability — instead of the full indicator dump.
// This is the "one number instead of 25 fields" view.
//
// GET /.netlify/functions/confluence                       → saved watchlist
// GET /.netlify/functions/confluence?symbols=XAU/USD,BTC/USD
// GET /.netlify/functions/confluence?symbols=XAU/USD&email=yes
// POST {symbols:[...], timeframes:[...], email:true}
// ============================================================
import deepAnalysis from "./deep-analysis.mjs";
import { sendEmail } from "./lib/_notify.mjs";
import { fmtConfluenceCard } from "./lib/_confluence.mjs";

function boardEmail(results) {
  const cards = results.map(r => {
    if (r.error) return `<div style="border:1px solid #2a2a42;border-radius:8px;padding:10px;margin:8px 0;background:#13131e;color:#f87171;font-size:12px">${r.symbol}: ${r.error}</div>`;
    return `<div style="margin:10px 0">
      <div style="font-size:14px;font-weight:700;color:#f1f5f9">${r.symbol} <span style="color:#7c8fa3;font-size:12px">@ ${r.price ?? "—"}</span></div>
      ${fmtConfluenceCard(r.confluence)}
    </div>`;
  }).join("");
  return `<div style="max-width:560px;margin:0 auto;font-family:Arial,sans-serif;background:#09090f;color:#f1f5f9;padding:22px;border-radius:12px">
    <div style="color:#fbbf24;font-weight:700;letter-spacing:2px;font-size:11px">KINGDOM IMPACT HOLDINGS</div>
    <div style="font-size:19px;font-weight:800;margin:6px 0 4px">Confluence Board</div>
    <p style="color:#7c8fa3;font-size:12px;margin-bottom:6px">Weighted alignment across timeframes, best first. GO only appears with a confirmed breakout/retest or ORB trigger — otherwise it's direction, not timing.</p>
    ${cards}
    <p style="color:#566070;font-size:11px;margin-top:14px">Not financial advice. Confirm on live chart before acting.</p>
  </div>`;
}

export default async (req) => {
  let symbols = [], timeframes = null, doEmail = false;
  let url = null;
  try { url = new URL(req.url); } catch {}
  if (req.method === "POST") {
    try {
      const b = await req.json();
      symbols = b.symbols || [];
      timeframes = b.timeframes || null;
      doEmail = !!b.email;
    } catch {}
  } else if (url) {
    const q = url.searchParams.get("symbols");
    if (q) symbols = q.split(",").map(s => s.trim()).filter(Boolean);
    const tf = url.searchParams.get("timeframes");
    if (tf) timeframes = tf.split(",").map(s => s.trim()).filter(Boolean);
    doEmail = url.searchParams.get("email") === "yes";
  }

  // Reuse the same TA engine + Blobs cache as deep-analysis (no duplicate API hits
  // within the cache window); we just don't want it to ALSO send the full digest.
  const res = await runDeepAnalysis({ symbols, timeframes, doEmail: false });
  if (!res.ok) return json(res, 500);

  const board = res.results.map(r => r.error
    ? { symbol: r.symbol, error: r.error }
    : { symbol: r.symbol, price: r.price, confluence: r.confluence }
  );

  if (doEmail) {
    const top = board.find(b => b.confluence);
    const subj = top ? `📊 Confluence — ${top.symbol} ${top.confluence.score}/100 ${top.confluence.bias}` : "📊 Confluence Board";
    try { await sendEmail(subj, boardEmail(res.results)); } catch {}
  }

  return json({ ok: true, board });
};

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj, null, 2), { status, headers: { "Content-Type": "application/json" } });
}
