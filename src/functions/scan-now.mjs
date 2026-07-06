// On-demand scan — the control panel POSTs a list of symbols, gets graded setups back.
// When email:true is passed, runs the full committee + filter validation, auto-places
// the top setup on DEMO (no tap required), AND generates LIVE confirm links so you can
// tap LIVE or LIVE_2 from the same email. One email: board + committee + demo result + live buttons.
import { scanWatchlist, runScanValidatedWithLiveLink } from "./lib/_scan-core.mjs";
import { ASSET_LOOKUP } from "./lib/_assets.mjs";

export default async (req) => {
  if (req.method !== "POST") return new Response("POST only", { status: 405 });
  try {
    const body = await req.json();
    let symbols = Array.isArray(body.symbols) ? body.symbols.filter(s => ASSET_LOOKUP[s]).slice(0, 20) : [];
    if (!symbols.length) return Response.json({ ok: false, error: "No valid symbols selected." }, { status: 400 });

    if (body.email === true) {
      // Full validation path — scan + committee + auto-demo + LIVE confirm links
      const baseUrl = new URL(req.url).origin;
      const overrideLot = body.overrideLot != null ? Number(body.overrideLot) : undefined;
      const result = await runScanValidatedWithLiveLink({ label: "On-Demand", baseUrl, symbols, overrideLot });
      return Response.json({ ok: true, ...result });
    }

    // Non-email path — return raw data to the panel as before
    const { macro, setups } = await scanWatchlist(symbols);
    return Response.json({ ok: true, macro, setups, emailed: false });
  } catch (e) {
    return Response.json({ ok: false, error: e.message }, { status: 500 });
  }
};
