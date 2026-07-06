import { ENV } from "../../shims/env.mjs";


const CFG = {
  get TD_KEY() { return ENV.TWELVE_DATA_KEY; },
};
// ============================================================
// CROSS-MARKET MACRO FLOW ENGINE v1.1
// Integrates DXY, Bonds (US10Y nominal + real), Gold, Equities,
// VIX, and Commodity signals into a unified macro framework.
//
// All data is sourced from free public APIs — no paid plan needed:
//   DXY           → Yahoo Finance ICE Dollar Index futures (DX-Y.NYB),
//                   falls back to the EUR/JPY/GBP synthetic proxy if
//                   Yahoo is unavailable
//   US10Y nominal → US Treasury fiscal data API
//   US10Y real    → FRED DFII10 (10-Year TIPS / real yield, free,
//                   no key) — this is the yield series gold actually
//                   tracks; nominal yield alone can mislead when
//                   breakeven inflation is moving too
//   Gold price    → goldapi.io / Twelve Data fallback
//   VIX proxy     → FRED API (free, no key for public series)
//   Equities      → Twelve Data SPY quote (covers most users' TD key)
//
// [2026-07-02] v1.1: DXY switched from synthetic basket-proxy to the
// actual ICE DXY futures quote (available for free via the same Yahoo
// feed already used for candles), and a real (TIPS) yield series was
// added alongside nominal — real yields are the more direct/standard
// institutional driver for gold specifically. Nominal yield is kept as
// a fallback signal when the FRED real-yield fetch fails, and both are
// still returned so other symbols' scoring is unaffected.
//
// Exported API:
//   getMacroFlow()          → full cross-market picture + regime signal
//   getMacroContext(symbol) → asset-specific read from the macro flow
//   macroBiasScore(symbol, direction, flow) → number -3..+3
// ============================================================


async function safeJson(url) {
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(5000) });
    if (!r.ok) return null;
    return await r.json();
  } catch { return null; }
}

// ---- DXY: real ICE Dollar Index futures via Yahoo (DX-Y.NYB) ----
// Same query1.finance.yahoo.com chart endpoint already used for candles
// elsewhere in the codebase (see _data-feeds.mjs quoteFromYahoo). This is
// the actual index institutions quote, not a synthetic basket — removes
// the approximation error the old EUR/JPY/GBP power-formula proxy had.
async function fetchDXYReal() {
  try {
    const d = await safeJson(
      "https://query1.finance.yahoo.com/v8/finance/chart/DX-Y.NYB?interval=1d&range=2d",
      { headers: { "User-Agent": "Mozilla/5.0" } }
    );
    const r = d?.chart?.result?.[0];
    const closes = r?.indicators?.quote?.[0]?.close || [];
    const price = closes[closes.length - 1];
    if (!price || !isFinite(price)) return null;
    return { value: +price.toFixed(2), proxy: false, source: "Yahoo (DX-Y.NYB)" };
  } catch { return null; }
}

// ---- DXY basket proxy (fallback only — used if the real Yahoo DXY
// quote above is unavailable, e.g. rate-limited or Yahoo outage) ----
async function fetchDXYProxy() {
  if (!CFG.TD_KEY) return null;
  try {
    const [eur, jpy, gbp] = await Promise.all([
      safeJson(`https://api.twelvedata.com/quote?symbol=EUR/USD&apikey=${CFG.TD_KEY}`),
      safeJson(`https://api.twelvedata.com/quote?symbol=USD/JPY&apikey=${CFG.TD_KEY}`),
      safeJson(`https://api.twelvedata.com/quote?symbol=GBP/USD&apikey=${CFG.TD_KEY}`),
    ]);
    const e = eur?.close ? parseFloat(eur.close) : null;
    const j = jpy?.close ? parseFloat(jpy.close) : null;
    const g = gbp?.close ? parseFloat(gbp.close) : null;
    if (!e || !j || !g) return null;
    const dxy = 56.5835 * Math.pow(e, -0.576) * Math.pow(j, 0.136) * Math.pow(g, -0.119);
    return { value: +dxy.toFixed(2), proxy: true, source: "synthetic basket (fallback)", components: { eur: e, jpy: j, gbp: g } };
  } catch { return null; }
}

// ---- DXY: real quote first, synthetic proxy fallback ----
async function fetchDXY() {
  const real = await fetchDXYReal();
  if (real) return real;
  return fetchDXYProxy();
}

// ---- US 10Y yield (US Treasury free API) — nominal ----
async function fetchYield() {
  try {
    const url = "https://api.fiscaldata.treasury.gov/services/api/fiscal_service/v2/accounting/od/avg_interest_rates?filter=security_desc:eq:Treasury%20Notes&sort=-record_date&page%5Bsize%5D=1";
    const d = await safeJson(url);
    const rate = d?.data?.[0]?.avg_interest_rate_amt;
    if (!rate) return null;
    return { value: parseFloat(rate), source: "US Treasury" };
  } catch { return null; }
}

// ---- US 10Y REAL yield (FRED DFII10 — 10-Year TIPS, free, no key) ----
// This is the series gold actually tracks: gold has no yield of its own,
// so its opportunity cost is the *real* (inflation-adjusted) return
// available elsewhere. Nominal yield can sit flat or rise while real
// yield falls (if breakeven inflation is rising faster) — that's a
// bullish-gold setup nominal-only scoring would miss entirely.
async function fetchRealYield() {
  try {
    const d = await safeJson(
      "https://fred.stlouisfed.org/graph/fredgraph.json?id=DFII10&vintage_date=" + new Date().toISOString().slice(0, 10)
    );
    if (d?.observations?.length) {
      const obs = d.observations.filter(o => o.value !== ".").pop();
      if (obs) return { value: parseFloat(obs.value), source: "FRED DFII10 (10Y TIPS)", date: obs.date };
    }
  } catch {}
  return null;
}

// ---- Gold price (goldapi fallback → Twelve Data) ----
async function fetchGold() {
  // Try goldapi.io (free tier, no key for basic)
  try {
    const d = await safeJson("https://www.goldapi.io/api/XAU/USD");
    if (d?.price) return { value: parseFloat(d.price), source: "goldapi" };
  } catch {}
  // Twelve Data fallback
  if (CFG.TD_KEY) {
    try {
      const d = await safeJson(`https://api.twelvedata.com/quote?symbol=XAU/USD&apikey=${CFG.TD_KEY}`);
      if (d?.close) return { value: parseFloat(d.close), source: "twelvedata" };
    } catch {}
  }
  return null;
}

// ---- Equity proxy: SPY via Twelve Data ----
async function fetchEquity() {
  if (!CFG.TD_KEY) return null;
  try {
    const d = await safeJson(`https://api.twelvedata.com/quote?symbol=SPY&apikey=${CFG.TD_KEY}`);
    if (!d?.close || !d?.previous_close) return null;
    const pct = ((parseFloat(d.close) - parseFloat(d.previous_close)) / parseFloat(d.previous_close)) * 100;
    return { value: parseFloat(d.close), pctChange: +pct.toFixed(3), source: "twelvedata" };
  } catch { return null; }
}

// ---- VIX proxy via FRED (St Louis Fed, free, no key for public series) ----
async function fetchVIX() {
  try {
    // FRED VIXCLS series — returns most recent observation
    const d = await safeJson("https://fred.stlouisfed.org/graph/fredgraph.json?id=VIXCLS&vintage_date=" + new Date().toISOString().slice(0, 10));
    if (d?.observations?.length) {
      const obs = d.observations.filter(o => o.value !== ".").pop();
      if (obs) return { value: parseFloat(obs.value), source: "FRED", date: obs.date };
    }
  } catch {}
  return null;
}

// ---- Oil proxy: Twelve Data WTI ----
async function fetchOil() {
  if (!CFG.TD_KEY) return null;
  try {
    const d = await safeJson(`https://api.twelvedata.com/quote?symbol=WTI/USD&apikey=${CFG.TD_KEY}`);
    if (!d?.close || !d?.previous_close) return null;
    const pct = ((parseFloat(d.close) - parseFloat(d.previous_close)) / parseFloat(d.previous_close)) * 100;
    return { value: parseFloat(d.close), pctChange: +pct.toFixed(3), source: "twelvedata" };
  } catch { return null; }
}

// ====================================================================
// REGIME CLASSIFICATION FROM MACRO FLOW
// ====================================================================

function classifyMacroRegime({ dxy, yield10y, realYield10y, gold, equity, vix, oil }) {
  const signals = [];
  let riskScore = 0; // positive = risk-on, negative = risk-off

  // DXY: strong dollar = risk-off for commodities, EM
  if (dxy?.value) {
    if (dxy.value > 104) { riskScore -= 1; signals.push("DXY strong (>104) → risk-off"); }
    else if (dxy.value < 100) { riskScore += 1; signals.push("DXY weak (<100) → risk-on"); }
    else { signals.push(`DXY neutral (${dxy.value})`); }
  }

  // Yields: rising yields = hawkish = risk-off for equities/gold
  if (yield10y?.value) {
    if (yield10y.value > 4.5) { riskScore -= 1; signals.push(`US10Y high (${yield10y.value}%) → risk-off`); }
    else if (yield10y.value < 3.5) { riskScore += 1; signals.push(`US10Y low (${yield10y.value}%) → risk-on`); }
    else { signals.push(`US10Y neutral (${yield10y.value}%)`); }
  }

  // Real yields (10Y TIPS): the more direct read on "opportunity cost of
  // holding a non-yielding asset" — weighted independently of nominal so
  // a divergence between the two (e.g. nominal flat, real falling because
  // breakevens are rising) still moves the regime score.
  if (realYield10y?.value != null) {
    if (realYield10y.value > 2.0) { riskScore -= 1; signals.push(`Real 10Y yield high (${realYield10y.value}%) → risk-off / gold headwind`); }
    else if (realYield10y.value < 1.0) { riskScore += 1; signals.push(`Real 10Y yield low (${realYield10y.value}%) → risk-on / gold tailwind`); }
    else { signals.push(`Real 10Y yield neutral (${realYield10y.value}%)`); }
  }

  // Equity: rising = risk-on
  if (equity?.pctChange != null) {
    if (equity.pctChange > 0.5) { riskScore += 2; signals.push(`Equities up ${equity.pctChange.toFixed(2)}% → risk-on`); }
    else if (equity.pctChange < -0.5) { riskScore -= 2; signals.push(`Equities down ${equity.pctChange.toFixed(2)}% → risk-off`); }
    else { signals.push(`Equities flat (${equity.pctChange.toFixed(2)}%)`); }
  }

  // VIX: elevated = fear = risk-off
  if (vix?.value) {
    if (vix.value > 25) { riskScore -= 2; signals.push(`VIX elevated (${vix.value}) → fear/risk-off`); }
    else if (vix.value > 18) { riskScore -= 1; signals.push(`VIX caution (${vix.value})`); }
    else { riskScore += 1; signals.push(`VIX low (${vix.value}) → calm/risk-on`); }
  }

  // Gold: rising gold = safe-haven demand = risk-off or dollar weakness
  if (gold?.value) {
    const goldRef = 2000; // baseline
    if (gold.value > 3000) { riskScore -= 0.5; signals.push(`Gold elevated (${gold.value}) → safe-haven bid`); }
  }

  // Oil: rising oil = growth demand = mild risk-on
  if (oil?.pctChange != null) {
    if (oil.pctChange > 1.5) { riskScore += 0.5; signals.push(`Oil up ${oil.pctChange.toFixed(2)}% → growth demand`); }
    else if (oil.pctChange < -1.5) { riskScore -= 0.5; signals.push(`Oil down ${oil.pctChange.toFixed(2)}% → demand concern`); }
  }

  // Classify
  let regime, confidence;
  if (riskScore >= 3) { regime = "risk_on"; confidence = Math.min(100, riskScore * 20); }
  else if (riskScore <= -3) { regime = "risk_off"; confidence = Math.min(100, Math.abs(riskScore) * 20); }
  else if (riskScore > 0) { regime = "mild_risk_on"; confidence = riskScore * 20; }
  else if (riskScore < 0) { regime = "mild_risk_off"; confidence = Math.abs(riskScore) * 20; }
  else { regime = "neutral"; confidence = 0; }

  return { regime, riskScore, confidence: +confidence.toFixed(1), signals };
}

// ====================================================================
// ASSET-SPECIFIC MACRO BIAS
// Richer than the simple macroBiasFor() in _scan-core
// ====================================================================

function assetMacroBias(symbol, direction, flow) {
  // direction: "Long" | "Short"
  let score = 0;
  const reasons = [];
  const dir = direction?.toLowerCase();
  const { dxy, yield10y, realYield10y, equity, vix, gold, oil, macroRegime } = flow;

  // --- Gold (XAU/USD) ---
  if (symbol === "XAU/USD" || symbol === "XAUUSD") {
    if (dxy?.value) {
      if (dxy.value < 100 && dir === "long") { score += 1.5; reasons.push("Weak DXY supports gold long"); }
      else if (dxy.value > 104 && dir === "long") { score -= 1.5; reasons.push("Strong DXY headwind for gold"); }
      else if (dxy.value > 104 && dir === "short") { score += 1; reasons.push("Strong DXY supports gold short"); }
    }
    // Real (TIPS) yield is the primary read for gold — it's the direct
    // opportunity-cost driver. Nominal yield only kicks in as a fallback
    // when the real-yield fetch failed, so gold never goes unscored on
    // this dimension, but real yield always wins when both are present.
    if (realYield10y?.value != null) {
      if (realYield10y.value > 2.0 && dir === "long") { score -= 1.5; reasons.push(`High real yield (${realYield10y.value}%) headwind for gold`); }
      else if (realYield10y.value < 1.0 && dir === "long") { score += 1.5; reasons.push(`Low/negative real yield (${realYield10y.value}%) supports gold`); }
      else if (realYield10y.value > 2.0 && dir === "short") { score += 1; reasons.push(`High real yield (${realYield10y.value}%) supports gold short`); }
    } else if (yield10y?.value) {
      if (yield10y.value > 4.5 && dir === "long") { score -= 1; reasons.push("High nominal yields headwind for gold (real yield unavailable, using nominal)"); }
      else if (yield10y.value < 3.5 && dir === "long") { score += 1; reasons.push("Low nominal yields support gold (real yield unavailable, using nominal)"); }
    }
    if (vix?.value && vix.value > 20 && dir === "long") { score += 1; reasons.push("Elevated VIX → safe-haven gold bid"); }
    if (macroRegime?.regime === "risk_off" && dir === "long") { score += 1; reasons.push("Risk-off regime → gold favored"); }
    if (macroRegime?.regime === "risk_on" && dir === "long") { score -= 0.5; reasons.push("Risk-on reduces safe-haven demand"); }
  }

  // --- Forex: USD pairs ---
  if (["EURUSD", "GBP/USD", "AUD/USD", "NZD/USD"].includes(symbol)) {
    if (dxy?.value) {
      if (dxy.value > 104 && dir === "short") { score += 1.5; reasons.push("Strong DXY → USD pairs lower"); }
      if (dxy.value < 100 && dir === "long") { score += 1.5; reasons.push("Weak DXY → USD pairs higher"); }
    }
    if (macroRegime?.regime === "risk_on" && ["AUD/USD","NZD/USD"].includes(symbol) && dir === "long") {
      score += 1; reasons.push("Risk-on supports commodity currencies");
    }
  }

  if (symbol === "USDJPY" || symbol === "USD/JPY") {
    if (yield10y?.value && yield10y.value > 4.0 && dir === "long") { score += 1; reasons.push("High US yields support USD/JPY long"); }
    if (vix?.value && vix.value > 25 && dir === "short") { score += 1; reasons.push("Elevated VIX → JPY safe-haven bid"); }
    if (macroRegime?.regime === "risk_off" && dir === "short") { score += 1; reasons.push("Risk-off → JPY strength"); }
  }

  // --- Crypto ---
  if (["BTC/USD","ETH/USD","SOL/USD"].includes(symbol)) {
    if (macroRegime?.regime === "risk_on" && dir === "long") { score += 1.5; reasons.push("Risk-on supports crypto"); }
    if (macroRegime?.regime === "risk_off" && dir === "long") { score -= 1.5; reasons.push("Risk-off headwind for crypto"); }
    if (vix?.value && vix.value > 25 && dir === "long") { score -= 1; reasons.push("High VIX reduces risk appetite"); }
  }

  // --- Equities ---
  if (["SPY","QQQ","SPX500","US100"].includes(symbol)) {
    if (equity?.pctChange != null) {
      if (equity.pctChange > 0.5 && dir === "long") { score += 1; reasons.push("Equities trending higher"); }
      if (equity.pctChange < -0.5 && dir === "long") { score -= 1; reasons.push("Equities under pressure"); }
    }
    if (yield10y?.value && yield10y.value > 4.5 && dir === "long") { score -= 1; reasons.push("High yields compress equity multiples"); }
  }

  // Cap score
  score = Math.max(-3, Math.min(3, score));
  return { score: +score.toFixed(2), reasons, signal: score > 0.5 ? "aligned" : score < -0.5 ? "opposed" : "neutral" };
}

// ====================================================================
// MAIN EXPORT
// ====================================================================

export async function getMacroFlow() {
  // Fetch all in parallel where possible (yield, real yield, and VIX
  // don't use TD key; DXY tries Yahoo first, TD-key proxy as fallback)
  const [dxy, yield10y, realYield10y, gold, equity, vix, oil] = await Promise.all([
    fetchDXY(),
    fetchYield(),
    fetchRealYield(),
    fetchGold(),
    fetchEquity(),
    fetchVIX(),
    fetchOil(),
  ]);

  const macroRegime = classifyMacroRegime({ dxy, yield10y, realYield10y, gold, equity, vix, oil });

  return {
    dxy,
    yield10y,
    realYield10y,
    gold,
    equity,
    vix,
    oil,
    macroRegime,
    asOf: new Date().toISOString(),
  };
}

// Convenience: get macro context for a specific symbol + direction
export async function getMacroContext(symbol, direction) {
  const flow = await getMacroFlow();
  const bias = assetMacroBias(symbol, direction, flow);
  return { flow, bias };
}

// Standalone bias scorer (for use when flow is already fetched)
export function macroBiasScore(symbol, direction, flow) {
  return assetMacroBias(symbol, direction, flow);
}

// Backwards-compatible drop-in for getMacro() in _scan-core
// Returns { dxy, yield } in the same shape the old function did
export async function getMacroLegacy() {
  const flow = await getMacroFlow();
  return {
    dxy: flow.dxy?.value ?? null,
    dxyProxy: flow.dxy?.proxy ?? false,
    yield: flow.yield10y?.value ?? null,
    yieldNote: "US Treasury avg rates",
    realYield: flow.realYield10y?.value ?? null,
    realYieldNote: "FRED DFII10 (10Y TIPS)",
    // Extended fields (new callers can use these)
    equity: flow.equity,
    vix: flow.vix,
    oil: flow.oil,
    macroRegime: flow.macroRegime,
  };
}
