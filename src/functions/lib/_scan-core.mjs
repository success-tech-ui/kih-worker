// ============================================================
// KIH Multi-Asset Scan Core
// Generic engine: fetches a quote for any symbol, grades a setup
// across ALL tiers (A+/A/B+/B), and (for the scheduled runner)
// emails the board via Resend or Brevo (see EMAIL_PROVIDER in _notify.mjs).
// Shared by scheduled + on-demand.
//
// Env vars (set in Netlify):
//   EMAIL_PROVIDER (resend | brevo — optional, defaults to resend)
//   RESEND_API_KEY, BREVO_API_KEY, ALERT_EMAIL_TO, ALERT_EMAIL_FROM, TWELVE_DATA_KEY
// ============================================================
import { ASSET_LOOKUP, ASSET_CLASSES, DEFAULT_WATCHLIST } from "./_assets.mjs";
import { fetchCandles, structure, dealingRange, adx, atr, ema, volumeConfirm, analyzeSymbol, smtDivergence } from "./_ta.mjs";
import { getMacroLegacy, macroBiasScore } from "./_macro-flow.mjs";
import { estimateExecutionCosts } from "./_execution-quality.mjs";
import { getQuote as getQuoteMulti } from "./_data-feeds.mjs";
import { sendEmail as sendEmailShared } from "./_notify.mjs";
import { calculatePositionSize } from "./_dynamic-sizing.mjs";
import { classifyRegime } from "./_regime-detector.mjs";
import { demoAutoExecGradeOk, DEMO_AUTOEXEC_MIN_GRADE } from "./_exec-guardrails.mjs";
import { isMarketOpen } from "./_market-hours.mjs";

import { getStore } from "../../shims/blobs-kv-shim.mjs";
import { ENV } from "../../shims/env.mjs";


const CFG = {
  get TD_KEY() { return ENV.TWELVE_DATA_KEY; },
  get TA_UPGRADE_MAX() { return parseInt(ENV.SCAN_TA_UPGRADE_MAX || "6"); },
  get TA_UPGRADE_MIN_SCORE() { return parseInt(ENV.SCAN_TA_UPGRADE_MIN_SCORE || "1"); },
  get TA_UPGRADE_INTERVAL() { return ENV.SCAN_TA_INTERVAL || "1h"; },
  get TA_UPGRADE_SIZE() { return parseInt(ENV.SCAN_TA_SIZE || "260"); },
  get TA_UPGRADE_PACE_MS() { return parseInt(ENV.SCAN_TA_PACE_MS || "0"); },
  get TA_UPGRADE_TIME_BUDGET_MS() { return parseInt(ENV.SCAN_TA_TIME_BUDGET_MS || "20000"); },
};
// ---- Stage-2 TA upgrade tuning ----
// scanWatchlist() grades every symbol with a cheap quote-only heuristic first
// (Stage 1, unlimited symbols, no extra API cost). It then spends a LIMITED
// number of real candle fetches (Stage 2) on only the strongest Stage-1
// candidates, because Twelve Data's free tier is ~8 req/min and Netlify
// functions have a hard wall-clock limit. Tune via env vars if you upgrade
// your Twelve Data plan or move scan-now off the free tier.

// ============================================================
// SMT DIVERGENCE PAIRS (V4.3 upgrade)
// Correlated-pair (intermarket) divergence: when one makes a new HIGH/LOW
// but the correlated asset fails, it signals institutional distribution.
// Pairs are ONE additional fetchCandles call each (per scan pass).
// Override via env SCAN_SMT_PAIRS (JSON array) or add pairs below.
// Set SCAN_SMT_ENABLED=false to skip if you're near your API limit.
// ============================================================
const DEFAULT_SMT_PAIRS = [
  { asset1: "EUR/USD", asset2: "GBP/USD", note: "Forex majors — failure here = DXY-driven divergence" },
  { asset1: "XAU/USD", asset2: "XAG/USD", note: "Metals — Gold leads, Silver confirms. Divergence = exhaustion" },
  { asset1: "BTC/USD", asset2: "ETH/USD", note: "Crypto — BTC leads sentiment, ETH confirms risk-on/off" },
];

// ---------- FETCH HELPERS ----------
async function safeJson(url, opts) {
  const r = await fetch(url, opts);
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.json();
}

// Generic quote for any symbol — delegates to the multi-provider feed router
// (_data-feeds.mjs) which tries Twelve Data → Alpha Vantage → Yahoo Finance → gold-api.
// The `src` field on the returned object shows which provider delivered the price.
export async function getQuote(symbol) {
  return getQuoteMulti(symbol);
}

// Shared macro context (gold/risk backdrop). DXY + US10Y.
// NOTE: Twelve Data's free Basic plan does NOT cover indices (DXY, TNX),
// so we derive DXY from a free forex basket and pull the US10Y yield from
// the US Treasury's free fiscal data API. No paid plan required.
// getMacro now delegates to _macro-flow.mjs for richer cross-market data
// while preserving the { dxy, yield } shape expected by existing callers.
// Extended fields (equity, vix, oil, macroRegime) are available for new callers.
export async function getMacro() {
  try {
    return await getMacroLegacy();
  } catch {
    // Hard fallback: original minimal implementation
    const out = { dxy: null, yield: null };
    if (CFG.TD_KEY) {
      try {
        const [eur, jpy, gbp] = await Promise.all([
          safeJson(`https://api.twelvedata.com/quote?symbol=EUR/USD&apikey=${CFG.TD_KEY}`),
          safeJson(`https://api.twelvedata.com/quote?symbol=USD/JPY&apikey=${CFG.TD_KEY}`),
          safeJson(`https://api.twelvedata.com/quote?symbol=GBP/USD&apikey=${CFG.TD_KEY}`),
        ]);
        const e = eur?.close ? parseFloat(eur.close) : null;
        const j = jpy?.close ? parseFloat(jpy.close) : null;
        const g = gbp?.close ? parseFloat(gbp.close) : null;
        if (e && j && g) {
          out.dxy = +(56.5835 * Math.pow(e, -0.576) * Math.pow(j, 0.136) * Math.pow(g, -0.119)).toFixed(2);
          out.dxyProxy = true;
        }
      } catch {}
    }
    try {
      const url = "https://api.fiscaldata.treasury.gov/services/api/fiscal_service/v2/accounting/od/avg_interest_rates?filter=security_desc:eq:Treasury%20Notes&sort=-record_date&page%5Bsize%5D=1";
      const d = await safeJson(url);
      const rate = d?.data?.[0]?.avg_interest_rate_amt;
      if (rate) { out.yield = parseFloat(rate); out.yieldNote = "avg Treasury Notes rate"; }
    } catch {}
    return out;
  }
}

// ---------- GRADING ----------
// How macro affects each asset class (rising DXY/yields):
//   Commodities (gold/silver): bearish
//   Forex (USD pairs): depends, treat USD-strength as neutral-to-mixed → light weight
//   Indices/Stocks/ETFs: rising yields mildly bearish for growth
//   Crypto: risk-off bearish
function macroBiasFor(cls, macro) {
  if (macro.dxy == null && macro.yield == null) return { bias: 0, notes: [] };
  const firmDXY = macro.dxy != null && macro.dxy >= 104.5;
  const hiYield = macro.yield != null && macro.yield >= 4.2;
  const notes = [];
  if (macro.dxy != null) notes.push(`DXY ${macro.dxy}`);
  if (macro.yield != null) notes.push(`US10Y ${macro.yield}%`);
  let bias = 0;
  const strongUSD = firmDXY || hiYield;
  if (cls === "Commodities") bias = strongUSD ? -1 : +1;
  else if (cls === "Crypto") bias = strongUSD ? -1 : +1;
  else if (cls === "Indices" || cls === "Stocks" || cls === "ETFs") bias = hiYield ? -1 : +1;
  else bias = 0; // Forex: USD direction handled per-pair elsewhere; keep neutral
  return { bias, notes };
}

// Minimum stop distance per asset, so a thin data range never produces a
// dangerously tight stop. Floors are in PRICE units of that asset.
function minStopFor(symbol, cls, px) {
  if (symbol === "XAU/USD") return 20;      // gold: at least $20
  if (symbol === "XAG/USD") return 0.5;     // silver
  if (symbol === "WTI/USD") return 1.0;     // oil
  if (cls === "Forex") return px * 0.0025;  // ~25 pips on a 1.xxxx pair
  if (cls === "Crypto") return px * 0.01;   // ~1% (e.g. ~$650 on BTC@65k)
  if (cls === "Indices" || cls === "Stocks" || cls === "ETFs") return px * 0.01; // ~1%
  return px * 0.004;
}

// Contract spec per asset: value of a 1.00 price move for 1 standard lot/unit.
// Used for position sizing so the numbers match a real broker ticket.
export function contractSpec(symbol, cls) {
  // {pipValuePerLot: $ per 1.00 price move per 1 lot, lotLabel}
  if (symbol === "XAU/USD") return { perPoint: 100, unit: "lots", note: "1 lot = 100oz, $1 move = $100" };
  if (symbol === "XAG/USD") return { perPoint: 5000, unit: "lots", note: "1 lot = 5000oz" };
  if (symbol === "WTI/USD") return { perPoint: 1000, unit: "lots", note: "1 lot = 1000 bbl" };
  if (cls === "Forex") {
    // For X/USD pairs, 1 standard lot (100k) → $10 per pip; pip = 0.0001 → $100k notional moves $10/0.0001 = $100,000 per 1.00.
    if (symbol.includes("JPY")) return { perPoint: 100000 / 100, unit: "lots", note: "1 lot = 100k, JPY pip 0.01" };
    return { perPoint: 100000, unit: "lots", note: "1 lot = 100k units" };
  }
  if (cls === "Crypto") return { perPoint: 1, unit: "units", note: "1 unit = 1 coin" };
  // Stocks / Indices(ETF) / ETFs: 1 share = $1 per $1 move
  return { perPoint: 1, unit: "shares", note: "1 share = $1 per $1 move" };
}

// Position sizing — shared by email + panel so the math is identical.
// Returns size, dollar risk, and a leverage P&L ladder.
export function sizePosition({ symbol, cls, entry, stop, tp1, tp2, account = 10000, riskPct = 1 }) {
  const spec = contractSpec(symbol, cls);
  const stopDist = Math.abs(entry - stop);
  const dollarRisk = account * (riskPct / 100);
  if (stopDist <= 0) return null;
  // size such that stopDist * perPoint * size = dollarRisk
  const size = dollarRisk / (stopDist * spec.perPoint);
  const tp1Profit = Math.abs(tp1 - entry) * spec.perPoint * size;
  const tp2Profit = Math.abs(tp2 - entry) * spec.perPoint * size;
  const notional = entry * spec.perPoint * size;
  // Leverage ladder: margin required at each tier = notional / leverage
  const ladder = [500, 1000, 2000].map(lev => ({
    lev,
    margin: notional / lev
  }));
  return {
    spec, size: +size.toFixed(size < 1 ? 3 : 2), unit: spec.unit,
    dollarRisk: +dollarRisk.toFixed(2),
    stopDist: +stopDist.toFixed(symbol.includes("JPY") ? 3 : cls === "Forex" ? 5 : 2),
    tp1Profit: +tp1Profit.toFixed(2), tp2Profit: +tp2Profit.toFixed(2),
    notional: +notional.toFixed(2), ladder, account, riskPct
  };
}

// Fetch a compact real-candle TA snapshot for the Stage-2 upgrade pass.
// Returns null on ANY failure (rate limit, network, thin data) — the scan
// must never break because an upgrade fetch failed; the symbol just keeps
// its Stage-1 quick grade.
async function fetchTASnapshot(symbol) {
  try {
    const candles = await fetchCandles(symbol, CFG.TA_UPGRADE_INTERVAL, CFG.TA_UPGRADE_SIZE);
    if (!candles || candles.length < 30) return null; // too thin to trust ADX/structure
    const closes = candles.map(c => c.close);
    return {
      atr: atr(candles),
      adx: adx(candles),
      structure: structure(candles),
      dealingRange: dealingRange(candles),
      volume: volumeConfirm(candles),
      ema20: ema(closes, 20),
      ema50: ema(closes, 50),
      ema200: ema(closes, 200),
    };
  } catch (e) {
    return null;
  }
}

// Build a graded setup for one symbol from its quote + macro.
// `ta` (optional) is a snapshot from fetchTASnapshot() — when present, the
// grade is backed by real candles (ADX, EMA stack, volume, structure/BOS)
// instead of just the quote's intraday hi/lo. See scanWatchlist() for how
// `ta` gets populated.
export function buildSetup(symbol, quote, macro, ta = null) {
  if (!quote || !quote.price) return null;
  const meta = ASSET_LOOKUP[symbol] || { name: symbol, cls: "Other" };
  const px = quote.price;

  // Structural reference: prefer the TA engine's real swing-based dealing
  // range over the raw session quote when a Stage-2 snapshot is available.
  const taDR = ta?.dealingRange || null;
  const taStruct = ta?.structure || null;
  const hi = taDR?.high ?? (quote.high || px * 1.006);
  const lo = taDR?.low ?? (quote.low || px * 0.994);
  const mid = taDR?.mid ?? (hi + lo) / 2;
  const range = Math.max(hi - lo, px * 0.004);
  const minStop = minStopFor(symbol, meta.cls, px);

  const { bias: mBias, notes: mNotes } = macroBiasFor(meta.cls, macro);
  const inPremium = px > mid;
  const structureBias = inPremium ? -1 : +1; // sell premium, buy discount (mean-reversion read)

  // ============================================================
  // OPTION 1 — TREND GATE: override discount/premium direction
  // when real TA data shows ADX, EMA stack, AND BOS all agree on trend.
  // A 49 ADX downtrend should fire Short, not Long, even if price dipped
  // into a discount zone (pullbacks are normal inside downtrends).
  // Falls back to the original structureBias when there's no trend signal.
  // ============================================================
  let trendBias = structureBias; // default: mean-reversion (no TA data)
  let trendGateApplied = false;
  let trendGateNote = null;

  if (ta && ta.adx && ta.structure && ta.ema20 != null && ta.ema50 != null) {
    const adxTrending = ta.adx.regime === "trending" || ta.adx.regime === "strong-trend";
    const emaLong  = ta.ema20 > ta.ema50; // EMA stack bullish
    const emaShort = ta.ema20 < ta.ema50; // EMA stack bearish
    const bosLong  = ta.structure.event?.startsWith("BOS up");
    const bosShort = ta.structure.event?.startsWith("BOS down");
    const trendLong = ta.adx.plusDI > ta.adx.minusDI;  // DI+ dominates → bullish
    const trendShort = ta.adx.minusDI > ta.adx.plusDI; // DI- dominates → bearish

    // All three signals (ADX direction, EMA stack, BOS) must agree — a 2/3
    // isn't enough to override a mean-reversion read with confidence.
    const strongLong  = adxTrending && trendLong  && emaLong;
    const strongShort = adxTrending && trendShort && emaShort;

    if (strongShort) {
      trendBias = -1; // Trend gate fires Short
      trendGateApplied = true;
      trendGateNote = `Trend gate: ADX ${ta.adx.adx} (${ta.adx.regime}) + EMA stack bearish + DI- dominant → Short override`;
    } else if (strongLong) {
      trendBias = +1; // Trend gate fires Long
      trendGateApplied = true;
      trendGateNote = `Trend gate: ADX ${ta.adx.adx} (${ta.adx.regime}) + EMA stack bullish + DI+ dominant → Long override`;
    }
    // else: no clear trend signal → keep structureBias (mean-reversion)
  }

  const direction = trendBias < 0 ? "Short" : "Long";
  const agree = (mBias < 0 && trendBias < 0) || (mBias > 0 && trendBias > 0);

  // ============================================================
  // OPTION 2 — MINI-CONFLUENCE PRE-CHECK:
  // If the final direction still disagrees with what the TA signals say
  // (e.g. trend gate didn't fire but ADX + EMA lean the other way),
  // flag it as counter-trend so the email makes the conflict visible
  // before it ever becomes a dead confirm link.
  // ============================================================
  let counterTrend = false;
  let counterTrendNote = null;

  if (ta && ta.adx && ta.structure && ta.ema20 != null && ta.ema50 != null && !trendGateApplied) {
    // Mini-confluence bias: what does the TA engine think?
    const adxTrending = ta.adx.regime === "trending" || ta.adx.regime === "strong-trend";
    const miniLong  = adxTrending && ta.adx.plusDI  > ta.adx.minusDI && ta.ema20 > ta.ema50;
    const miniShort = adxTrending && ta.adx.minusDI > ta.adx.plusDI  && ta.ema20 < ta.ema50;
    const miniScore = miniLong ? 1 : miniShort ? -1 : 0;

    if (miniScore !== 0 && Math.sign(miniScore) !== Math.sign(trendBias)) {
      counterTrend = true;
      counterTrendNote = `⚠️ Counter-trend: discount/premium scan says ${direction}, but ADX ${ta.adx.adx} (${ta.adx.regime}) + EMA stack lean ${miniShort ? "Short" : "Long"} — confirm-time rejection likely`;
    }
  }

  // Round to the right number of decimals for the asset so prices don't collapse.
  const dp = symbol.includes("JPY") ? 3
    : meta.cls === "Forex" ? 5
    : px < 10 ? 4         // low-priced (e.g. some crypto/forex)
    : 2;                  // gold, indices, stocks, BTC, etc.
  const r = v => +v.toFixed(dp);

  // Stop placement: prefer the actual last swing high/low from market
  // structure over the session quote's hi/lo, and size the buffer off ATR
  // (real volatility) instead of a flat 15% of the session range when a
  // TA snapshot is available. Falls back to the original heuristic otherwise.
  const refHi = taStruct?.recentSwingHigh ?? hi;
  const refLo = taStruct?.recentSwingLow ?? lo;
  const atrValue = (ta?.atr != null && ta.atr > 0) ? ta.atr : null;
  const atrBuffer = atrValue ? atrValue * 0.5 : null;
  const buffer = atrBuffer ?? (range * 0.15);
  // Cap the stop distance at 2× ATR to prevent massive structural stops
  // (e.g. daily swing high on gold $400 away) from producing untradeable sizing.
  // If ATR is unavailable, cap at 3× the minimum stop for the asset.
  const maxStopDist = atrValue ? atrValue * 2 : minStop * 3;
  let entry, stop, tp1, tp2;
  if (direction === "Short") {
    entry = r(px);
    // stop above structure high + buffer, capped at 2× ATR from entry
    let rawStop = refHi + buffer;
    if (rawStop - entry < minStop) rawStop = entry + minStop;
    if (rawStop - entry > maxStopDist) rawStop = entry + maxStopDist;
    stop = r(rawStop);
    const risk = stop - entry;
    tp1 = r(entry - 2 * risk);
    tp2 = r(entry - 3.5 * risk);
  } else {
    entry = r(px);
    // stop below structure low - buffer, capped at 2× ATR from entry
    let rawStop = refLo - buffer;
    if (entry - rawStop < minStop) rawStop = entry - minStop;
    if (entry - rawStop > maxStopDist) rawStop = entry - maxStopDist;
    stop = r(rawStop);
    const risk = entry - stop;
    tp1 = r(entry + 2 * risk);
    tp2 = r(entry + 3.5 * risk);
  }
  const risk = Math.abs(entry - stop);
  const rr1 = Math.abs(tp1 - entry) / risk;

  let score = 0;
  if (agree) score += 2;
  if (Math.abs(px - mid) > range * 0.2) score += 1;
  if (rr1 >= 2) score += 1;
  if (macro.dxy != null && macro.yield != null) score += 1;

  // ---- Real-candle confluence (only when a Stage-2 TA snapshot landed) ----
  // A quote-only setup tops out at 5 points (the four checks above), which —
  // under the thresholds below — caps it at B+. A+/A require actual
  // multi-factor confirmation from real candles, not just the quick
  // premium/discount + macro heuristic.
  const taVerified = !!(ta && taStruct && ta.adx);
  const taNotes = [];
  if (taVerified) {
    const adxAgrees = ta.adx.regime !== "no-trend" &&
      ((direction === "Long" && ta.adx.plusDI > ta.adx.minusDI) ||
       (direction === "Short" && ta.adx.minusDI > ta.adx.plusDI));
    if (adxAgrees) score += 2;
    taNotes.push(`ADX ${ta.adx.adx} (${ta.adx.regime}) ${adxAgrees ? "confirms" : "doesn't confirm"} ${direction.toLowerCase()}`);

    let emaAgrees = false;
    if (ta.ema20 != null && ta.ema50 != null) {
      emaAgrees = direction === "Long" ? (px > ta.ema20 && ta.ema20 > ta.ema50) : (px < ta.ema20 && ta.ema20 < ta.ema50);
      if (emaAgrees) score += 1;
      taNotes.push(`EMA20/50 stack ${emaAgrees ? "aligned with" : "mixed vs"} ${direction.toLowerCase()}`);
    }

    const volAgrees = !!(ta.volume && ta.volume.state !== "low");
    if (volAgrees) score += 1;
    if (ta.volume) taNotes.push(`Volume ${ta.volume.state} (${ta.volume.ratio}x avg${ta.volume.synthetic ? ", range proxy" : ""})`);

    const bosAgrees = (direction === "Long" && taStruct.event?.startsWith("BOS up")) ||
                       (direction === "Short" && taStruct.event?.startsWith("BOS down"));
    if (bosAgrees) score += 1;
    taNotes.push(`Structure: ${taStruct.trend}${taStruct.event !== "none" ? " · " + taStruct.event : ""}`);
  }

  let grade = score >= 8 ? "A+" : score >= 6 ? "A" : score >= 4 ? "B+" : score >= 1 ? "B" : "C";

  const confluence = [
    ...mNotes,
    inPremium ? "Price in premium (favors shorts)" : "Price in discount (favors longs)",
    agree ? "Macro + structure agree" : "Macro/structure mixed — caution",
    `R:R at TP1 ≈ 1:${rr1.toFixed(1)}`,
    ...taNotes,
    taVerified ? "🔬 TA-verified (real candles)" : "⚡ Quick grade (quote-only)",
    trendGateApplied ? `🎯 ${trendGateNote}` : null,
    counterTrend ? counterTrendNote : null,
  ].filter(Boolean);

  // maxScore tracks the true ceiling for this setup's score so any "/N" badge
  // stays honest — base scoring above tops out at 10, but the SMT-confirmation
  // bonus below can add +2 on top of that, so a fixed "/10" label goes stale
  // (and can render something nonsensical like "12/10") the moment SMT confirms.
  const setup = { symbol, name: meta.name, cls: meta.cls, direction, grade, score, maxScore: 10, entry, stop, tp1, tp2, rr1: rr1.toFixed(1), confluence, price: px, pctChange: quote.pctChange, src: quote.src, taVerified, trendGateApplied, counterTrend };
  // Attach sizing using actual account balance from env (SCAN_ACCOUNT_SIZE),
  // falling back to $10k only if the env var is not set. This means the
  // dollar risk / lot size shown in the briefing email matches your real account
  // rather than a hypothetical — no more mismatch between email card and broker fill.
  const accountSize = parseFloat(ENV.SCAN_ACCOUNT_SIZE || "10000");
  setup.sizing = sizePosition({ symbol, cls: meta.cls, entry, stop, tp1, tp2, account: accountSize, riskPct: 1 });
  setup._accountSizeNote = ENV.SCAN_ACCOUNT_SIZE
    ? `$${accountSize.toLocaleString()} (from SCAN_ACCOUNT_SIZE env)`
    : `$${accountSize.toLocaleString()} (default — set SCAN_ACCOUNT_SIZE to match your real account)`;
  // attach execution cost estimate (slippage + spread model)
  try {
    setup.executionCosts = estimateExecutionCosts({
      symbol, direction: setup.direction,
      entryPrice: entry, stopPrice: stop, tp1Price: tp1,
      atr: ta?.atr ?? null,
    });
  } catch { /* non-fatal */ }
  return setup;
}

// Scan a whole watchlist → array of graded setups (best grade first).
//
// Two stages:
//   1. Quick quote-based grade for every symbol (cheap, always runs).
//   2. Real-candle TA upgrade for the strongest Stage-1 candidates only
//      (bounded by CFG.TA_UPGRADE_MAX + a time budget) — ONE daily candle fetch
//      per symbol, reused by the committee step downstream (see analyzeSymbol
//      call below). No multi-timeframe burst, no second fetch on fallback.
// Stage 2 failures (rate limit, network, thin data) are silent: the symbol
// just keeps its Stage-1 quick grade instead of breaking the scan.
export async function scanWatchlist(symbols) {
  const macro = await getMacro();
  const out = [];
  const quotes = {};
  for (const sym of symbols) {
    const q = await getQuote(sym);
    quotes[sym] = q;
    const s = buildSetup(sym, q, macro);
    if (s) out.push(s);
    else out.push({ symbol: sym, name: (ASSET_LOOKUP[sym]?.name || sym), unavailable: true });
  }

  // ---- Stage 2: upgrade the strongest quick-grade candidates with real TA ----
  const candidates = out
    .filter(s => !s.unavailable && s.score >= CFG.TA_UPGRADE_MIN_SCORE)
    .sort((a, b) => b.score - a.score)
    .slice(0, CFG.TA_UPGRADE_MAX);

  const startedAt = Date.now();
  for (let i = 0; i < candidates.length; i++) {
    // Stop starting NEW upgrades once we're near the time budget — whatever
    // hasn't been upgraded yet just keeps its quick grade (never blocks the response).
    if (Date.now() - startedAt > CFG.TA_UPGRADE_TIME_BUDGET_MS) break;
    const cand = candidates[i];
    // ONE candle fetch per symbol, period. Twelve Data's free tier is 8
    // req/min and the committee step downstream reuses this same result —
    // any more than 1 call here and the bucket is empty before committee
    // scoring even starts (see CHANGELOG: rate-limit storm root cause).
    // Daily is the right single timeframe for top-down bias (HTF structure,
    // order blocks, FVGs, dealing range) and is what htfTopDown anchors on.
    let fullAnalysis = null;
    let ta = null;
    try {
      // Yahoo has no rate limit — fetch full multi-TF stack so the confluence
      // scorer and committee have real data across all timeframes.
      fullAnalysis = await analyzeSymbol(cand.symbol, { timeframes: ["1day", "4h", "1h", "15min", "5min"], pace: 0 });
      fullAnalysis.cls = ASSET_LOOKUP[cand.symbol]?.cls || cand.cls;
      // Use daily as the primary TA snapshot for buildSetup()
      const daily = fullAnalysis.timeframes?.daily;
      if (daily && !daily.error) {
        ta = {
          atr: daily.atr,
          adx: daily.adx,
          structure: daily.structure,
          dealingRange: daily.dealingRange,
          volume: daily.volume,
          ema20: daily.ema20,
          ema50: daily.ema50,
          ema200: daily.ema200,
        };
      }
    } catch (_) {
      // Single daily fetch failed (rate limit / network) — no second attempt.
      // The candidate just keeps its Stage-1 quick grade.
      fullAnalysis = null;
      ta = null;
    }

    if (ta) {
      const upgraded = buildSetup(cand.symbol, quotes[cand.symbol], macro, ta);
      if (upgraded) {
        // Cache the full multi-TF analysis so committee scoring reuses it
        // without any additional Twelve Data API calls.
        if (fullAnalysis) upgraded._fullAnalysis = fullAnalysis;
        const idx = out.findIndex(s => s.symbol === cand.symbol);
        if (idx !== -1) out[idx] = upgraded;
      }
    }
    if (i < candidates.length - 1 && CFG.TA_UPGRADE_PACE_MS > 0) await new Promise(r => setTimeout(r, CFG.TA_UPGRADE_PACE_MS));
  }

  // ============================================================
  // SMT DIVERGENCE LIVE SCAN PASS (V4.3)
  // Run AFTER Stage 2 upgrades. For each configured SMT pair,
  // fetch both assets' candles (ONE call each) and check for
  // divergence. Results are stamped onto any matching setup in `out`.
  // Skipped if: SCAN_SMT_ENABLED=false, or time budget already exceeded,
  // or the Twelve Data key isn't set (no API calls possible).
  // ============================================================
  const smtEnabled = ENV.SCAN_SMT_ENABLED !== "false";
  const smtBudgetRemaining = CFG.TA_UPGRADE_TIME_BUDGET_MS - (Date.now() - startedAt);

  if (smtEnabled && CFG.TD_KEY && smtBudgetRemaining > 2000) {
    let smtPairs = DEFAULT_SMT_PAIRS;
    try {
      const envPairs = ENV.SCAN_SMT_PAIRS;
      if (envPairs) smtPairs = JSON.parse(envPairs);
    } catch { /* use default */ }

    for (const pair of smtPairs) {
      // Respect the overall scan time budget
      if (Date.now() - startedAt > CFG.TA_UPGRADE_TIME_BUDGET_MS) break;

      try {
        // Fetch candles for both assets in the pair
        // We use the same interval/size as Stage 2 upgrades for consistency
        const [c1, c2] = await Promise.all([
          fetchCandles(pair.asset1, CFG.TA_UPGRADE_INTERVAL, CFG.TA_UPGRADE_SIZE),
          fetchCandles(pair.asset2, CFG.TA_UPGRADE_INTERVAL, CFG.TA_UPGRADE_SIZE),
        ]);

        const result = smtDivergence(c1, c2, pair.asset1, pair.asset2);

        // Stamp SMT result onto any setup in the scan that matches either asset
        for (const setup of out) {
          if (setup.symbol === pair.asset1 || setup.symbol === pair.asset2) {
            if (!setup.smt) setup.smt = [];
            setup.smt.push({
              pair: `${pair.asset1} vs ${pair.asset2}`,
              result,
              pairNote: pair.note,
            });

            // If SMT divergence is detected AND it aligns with the setup direction,
            // boost the confluence score. If it conflicts, note it.
            if (result.divergence) {
              const smtBullish = result.divergence === "bullish";
              const smtBearish = result.divergence === "bearish";

              if ((smtBullish && setup.direction === "Long") || (smtBearish && setup.direction === "Short")) {
                // SMT confirms the setup — add to confluence notes and bump grade
                setup.confluence.push(`🔗 SMT confirms ${setup.direction}: ${result.note}`);
                setup.score = (setup.score || 0) + 2;
                setup.maxScore = (setup.maxScore || 10) + 2; // ceiling moves with the bonus — keeps the "/N" badge honest
                // Re-evaluate grade with new score
                setup.grade = setup.score >= 8 ? "A+" : setup.score >= 6 ? "A" : setup.score >= 4 ? "B+" : setup.score >= 1 ? "B" : "C";
                setup.smtSignal = "confirms";
              } else if ((smtBullish && setup.direction === "Short") || (smtBearish && setup.direction === "Long")) {
                // SMT conflicts — flag it
                setup.confluence.push(`⚠️ SMT conflict: ${result.note}`);
                setup.smtSignal = "conflicts";
              }
            }
          }
        }
      } catch (e) {
        // SMT fetch failure is silent — it's a bonus signal, not core
        console.log(`[scanWatchlist] SMT pair ${pair.asset1}/${pair.asset2} failed: ${e.message}`);
      }

      // Small pace delay between SMT pair fetches
      if (smtEnabled) await new Promise(r => setTimeout(r, 500));
    }
  }

  const rank = { "A+": 0, "A": 1, "B+": 2, "B": 3, "C": 4 };
  out.sort((a, b) => (rank[a.grade] ?? 9) - (rank[b.grade] ?? 9) || (b.score ?? -1) - (a.score ?? -1));
  return { macro, setups: out };
}

// ---------- GRADE VALIDATION (shared) ----------
// Runs the committee + 11-filter gate against EVERY graded setup and stamps
// each one with its true effective grade BEFORE any board/email HTML is built.
//
// This fixes two compounding bugs that let raw scan grades reach the inbox
// unfiltered:
//   1. Card badges were previously rendered from the raw, pre-filter scan
//      grade for every setup except (sometimes) the single "top" pick — and
//      even the top pick's own card badge was baked into boardHtml as a
//      string *before* its grade got corrected, so its badge was stale too.
//      Only a separate "Grade resolution" footer (shown for one setup only)
//      ever reflected the real, filtered outcome.
//   2. `setup.scanGrade = setup.scanGrade || setup.grade` was evaluated
//      *after* `setup.grade` had already been overwritten with the filtered
//      grade, so scanGrade silently collapsed to equal the effective grade
//      instead of preserving the original scan-time grade for comparison.
//
// Call this once, right after scanWatchlist(), before ranking/picking "top"
// and before fmtEmail() builds any card HTML. It mutates each setup in
// place: `grade` becomes the true effective/filtered grade (what the badge
// should show), `scanGrade` preserves the original pre-filter grade, and
// `filterVerdict` / `filterGradeResult` / `gradeResolution` are attached so
// callers don't need to re-run filters a second time on the same setup.
export async function validateAllSetups(setups) {
  const { scoreConfluence } = await import("./_confluence.mjs");
  const { runFilters, gradeFromFilterVerdict, resolveEffectiveGrade } = await import("./_filters.mjs");

  // Fetch open positions once and reuse for every setup in this batch —
  // cheaper than re-fetching per-setup, and gives every card in the same
  // email a consistent point-in-time view of the account.
  let openPositions = [];
  try {
    const ts = getStore("kih-trades");
    const posBlob = await ts.get("open-positions", { type: "json" });
    if (Array.isArray(posBlob)) openPositions = posBlob;
  } catch {}

  // Fetch macro (DXY/yield) and COT (commercial/"big bank" positioning) once
  // per batch too — same reasoning as openPositions above. Both are non-fatal
  // on failure: getMacro() already fails soft, and fetchCOT() returns
  // { ok:false } rather than throwing, so a feed outage degrades the relevant
  // filters to "skipped" rather than breaking the whole scan.
  const macro = await getMacro().catch(() => null);
  let cot = null;
  try {
    const { fetchCOT } = await import("./_intel-aggregate.mjs");
    cot = await fetchCOT();
  } catch { cot = null; }

  for (const s of setups) {
    if (s.unavailable) continue;

    // Capture the true scan-time grade BEFORE anything below can touch it.
    const trueScanGrade = s.grade;

    try {
      let confluenceResult = null;
      if (s._fullAnalysis) {
        s._fullAnalysis.cls = s._fullAnalysis.cls || s.cls;
        // Pass the setup's actual scanned direction so the committee grades
        // and gates the trade that will actually be placed. Without this,
        // scoreConfluence() derives bias purely from raw indicator votes —
        // for a contrarian setup (e.g. a premium short against an uptrend)
        // that can disagree with s.direction, and every downstream filter
        // (premium/discount zone, HTF gate, duplicate-position check) would
        // then silently evaluate the wrong, opposite-direction trade.
        confluenceResult = scoreConfluence(s._fullAnalysis, s.direction);
      }
      // Last resort: synthesize from scan score so all 11 filters still run.
      // s.score is on a 0-10 scale (0-12 if the SMT-confirmation bonus applied —
      // see s.maxScore); _confluence.mjs and _filters.mjs use 0-100, so scale
      // against the setup's actual ceiling rather than a hardcoded denominator.
      if (!confluenceResult || (confluenceResult.score ?? 0) < 20) {
        const scaledScore = Math.round(((s.score ?? 4) / (s.maxScore ?? 10)) * 100);
        confluenceResult = {
          score: Math.max(scaledScore, 20),
          bias: s.direction === "Long" ? "Long" : "Short",
          actionability: "go",
          symbol: s.symbol, cls: s.cls,
          direction: s.direction, timeframes: []
        };
      }

      const verdict = await runFilters(confluenceResult, {
        openPositions,
        sizing: s.sizing || null,
        taVerified: s.taVerified || false,
        trendGateApplied: s.trendGateApplied || false,
        macro,
        cot
      });
      const filterGradeResult = await gradeFromFilterVerdict(verdict, confluenceResult?.score ?? s.score ?? 0);
      const gradeResolution = resolveEffectiveGrade(trueScanGrade, filterGradeResult.filterGrade);

      s.scanGrade = trueScanGrade;
      s.grade = gradeResolution.effectiveGrade;
      s.filterVerdict = verdict;
      s.filterGradeResult = filterGradeResult;
      s.gradeResolution = gradeResolution;

      // ---- Dynamic sizing ESTIMATE for the email preview ----
      // Mirrors execute.mjs's actual placement-time call as closely as
      // possible (same regime inputs, same calculatePositionSize) so the
      // number shown here isn't just the flat 1% baseline (s.sizing) — it's
      // what the system would actually size this trade to if placed right
      // now. Two known gaps vs. the real execute.mjs call, both intentional
      // simplifications for a pre-trade preview:
      //   1. volatilityRatio is hardcoded to 1.0 here — matching execute.mjs,
      //      where atrBaseline is never actually populated by _ta.mjs, so
      //      volatilityRatio never moves off its 1.0 default there either.
      //      (high_volatility regime effectively can't fire today — see the
      //      note on that function.) This preview stays honest to that
      //      real behavior rather than "fixing" it here and silently
      //      diverging from what execute.mjs will actually do.
      //   2. openRiskToday/openRiskWeek are 0 — this preview isn't tied to
      //      one specific account, so it can't know that account's
      //      already-used risk budget the way execute.mjs can at confirm
      //      time. The real placement may size smaller if risk caps are
      //      already partly used.
      try {
        const accountSize = parseFloat(ENV.SCAN_ACCOUNT_SIZE || "10000");
        const dailyTf = s._fullAnalysis?.timeframes?.daily;
        const regimeInputs = { adx: dailyTf?.adx ?? 25, volatilityRatio: 1.0 };
        const regimeDetection = classifyRegime(regimeInputs, { equityIndex: 0 }, {});
        const regime = regimeDetection.detectedRegime?.id || "unknown";

        const dyn = calculatePositionSize({
          accountEquity: accountSize,
          entryPrice: s.entry,
          stopLossPrice: s.stop,
          confluenceScore: confluenceResult?.score ?? s.score ?? 55,
          regime,
          symbol: s.symbol,
          cls: s.cls,
        });

        const spec = s.sizing?.spec || contractSpec(s.symbol, s.cls);
        s.dynamicSizing = {
          ...dyn,
          unit: spec.unit,
          account: accountSize,
          tp1Profit: +(Math.abs(s.tp1 - s.entry) * spec.perPoint * dyn.positionSize).toFixed(2),
          tp2Profit: +(Math.abs(s.tp2 - s.entry) * spec.perPoint * dyn.positionSize).toFixed(2),
        };
      } catch (e) {
        console.log(`[validateAllSetups] Dynamic sizing estimate failed for ${s.symbol}: ${e.message}`);
        s.dynamicSizing = null;
      }
    } catch (e) {
      console.log(`[validateAllSetups] Committee check failed for ${s.symbol}: ${e.message}`);
      // Validation itself failed (not a filter rejection) — keep the scan
      // grade as-is rather than guessing, but make the miss visible so it
      // isn't mistaken for a clean pass.
      s.scanGrade = trueScanGrade;
      s.filterVerdict = null;
      s.filterGradeResult = null;
      s.gradeResolution = { effectiveGrade: trueScanGrade, source: "validation-failed", reason: `Committee check failed: ${e.message}` };
    }
  }

  // Re-rank now that grades may have shifted after filtering.
  const rank2 = { "A+": 0, "A": 1, "B+": 2, "B": 3, "C": 4, "F": 5 };
  setups.sort((a, b) => (rank2[a.grade] ?? 9) - (rank2[b.grade] ?? 9) || (b.score ?? -1) - (a.score ?? -1));
}

// ---------- EMAIL ----------
export function fmtEmail(macro, setups, sessionLabel, confirmsBySymbol = {}) {
  const now = new Date().toLocaleString("en-US", { timeZone: "America/Chicago" });
  const gc = { "A+": "#10b981", "A": "#34d399", "B+": "#fbbf24", "B": "#f87171", "C": "#94a3b8", "F": "#ef4444" };
  const gcBg = { "A+": "#064e3b", "A": "#065f46", "B+": "#78350f", "B": "#7f1d1d", "C": "#1e293b", "F": "#450a0a" };
  const gcText = { "A+": "#6ee7b7", "A": "#34d399", "B+": "#fbbf24", "B": "#f87171", "C": "#94a3b8", "F": "#fca5a5" };
  const dirBg = { "Long": "#1e3a5f", "Short": "#4a1942" };
  const dirText = { "Long": "#93c5fd", "Short": "#f0abfc" };

  const graded = setups.filter(s => !s.unavailable);
  const aPlus = graded.filter(s => s.grade === "A+").length;
  const aGrade = graded.filter(s => s.grade === "A").length;
  const bPlus = graded.filter(s => s.grade === "B+").length;

  // ---- Macro summary bar ----
  const dxyStr = macro.dxy != null ? macro.dxy + (macro.dxyProxy ? "*" : "") : "—";
  const yldStr = macro.yield != null ? macro.yield + "%" : "—";
  // macro.macroRegime is an object {regime, confidence, signals} from _macro-flow.mjs
  // Extract the string label; fall back to DXY-based heuristic if unavailable.
  const _rawRegime = macro.macroRegime;
  const _regimeStr = typeof _rawRegime === "string" ? _rawRegime
    : (_rawRegime?.regime ? _rawRegime.regime.replace(/_/g, "-") : null);
  const macroRegime = _regimeStr || (macro.dxy >= 104.5 ? "Risk-off" : macro.dxy <= 101 ? "Risk-on" : "Neutral");

  // ---- Per-setup cards ----
  const cards = setups.map((s, idx) => {
    if (s.unavailable) return `
    <div style="border:1px solid #2a2a42;border-radius:10px;padding:12px 16px;margin:10px 0;background:#13131e;color:#566070;font-size:13px;font-family:monospace">
      ${s.name} (${s.symbol}) — data unavailable this run
    </div>`;

    const isTop = idx === 0;
    const gradeColor = gc[s.grade] || "#94a3b8";
    const gradeBg = gcBg[s.grade] || "#1e293b";
    const gradeText = gcText[s.grade] || "#94a3b8";
    // If the filter gate downgraded this setup from its raw scan grade,
    // show that plainly on the badge itself instead of only in a footer
    // block that's easy to miss — the badge must never claim a better
    // outcome than what actually cleared the filters.
    const wasDowngraded = s.scanGrade && s.scanGrade !== s.grade;
    const downgradeNote = wasDowngraded
      ? `<div style="font-size:9px;color:#f87171;margin-top:2px;text-align:right">was ${s.scanGrade} — filter-downgraded</div>`
      : "";
    const risk = Math.abs(s.entry - s.stop);
    const rr1 = risk > 0 ? (Math.abs(s.tp1 - s.entry) / risk).toFixed(1) : "—";
    const rr2 = risk > 0 ? (Math.abs(s.tp2 - s.entry) / risk).toFixed(1) : "—";
    const dp = s.symbol?.includes("JPY") ? 3 : s.cls === "Forex" ? 5 : s.cls === "Commodities" ? 2 : 2;
    const fmt = v => v != null ? Number(v).toFixed(dp) : "—";

    const topBadge = isTop ? `<div style="background:#1a1a08;border:1px solid #854d0e;border-radius:6px;padding:5px 10px;margin-bottom:10px;font-size:11px;color:#fef08a;font-weight:700;letter-spacing:.5px">⭐ TOP PICK THIS SCAN</div>` : "";
    const counterWarn = s.counterTrend ? `<div style="background:#78350f;border:1px solid #f59e0b;border-radius:6px;padding:6px 10px;margin-bottom:10px;font-size:12px;color:#fde68a">⚠️ COUNTER-TREND — scanner disagrees with trend engine. Confirm on chart before entry.</div>` : "";
    const trendGate = s.trendGateApplied ? `<div style="background:#064e3b;border:1px solid #34d399;border-radius:6px;padding:6px 10px;margin-bottom:10px;font-size:12px;color:#6ee7b7">🎯 TREND GATE APPLIED — direction confirmed by trend engine.</div>` : "";

    // SMT divergence badge (V4.3)
    const smtBadge = s.smt?.length ? (() => {
      const confirming = s.smt.filter(x => x.result?.divergence && s.smtSignal === "confirms");
      const conflicting = s.smt.filter(x => x.result?.divergence && s.smtSignal === "conflicts");
      if (confirming.length) {
        return `<div style="background:#063b2b;border:1px solid #34d399;border-radius:6px;padding:6px 10px;margin-bottom:10px;font-size:12px;color:#6ee7b7">🔗 SMT CONFIRMS — ${confirming[0].result.note}</div>`;
      }
      if (conflicting.length) {
        return `<div style="background:#3b1f06;border:1px solid #f59e0b;border-radius:6px;padding:6px 10px;margin-bottom:10px;font-size:12px;color:#fde68a">⚠️ SMT CONFLICT — ${conflicting[0].result.note}</div>`;
      }
      return "";
    })() : "";
    const taTag = s.taVerified
      ? `<span style="background:#0c2030;border:1px solid #38bdf8;border-radius:20px;font-size:10px;color:#38bdf8;padding:2px 8px;font-weight:700">🔬 TA VERIFIED</span>`
      : `<span style="background:#1a1a2e;border:1px solid #2a2a42;border-radius:20px;font-size:10px;color:#566070;padding:2px 8px">⚡ QUICK</span>`;
    const smtTag = s.smt?.some(x => x.result?.divergence)
      ? (s.smtSignal === "confirms"
          ? `<span style="background:#063b2b;border:1px solid #34d399;border-radius:20px;font-size:10px;color:#34d399;padding:2px 8px;font-weight:700">🔗 SMT ✓</span>`
          : `<span style="background:#3b1f06;border:1px solid #f59e0b;border-radius:20px;font-size:10px;color:#fbbf24;padding:2px 8px;font-weight:700">⚠️ SMT ≠</span>`)
      : "";

    const confluenceRows = (s.confluence || []).map(c => {
      const isPositive = c.includes("agree") || c.includes("confirms") || c.includes("aligned") || c.includes("BOS") || c.includes("above avg") || c.includes("discount") || c.includes("premium") || c.includes("R:R");
      const dot = isPositive ? "#10b981" : "#566070";
      return `<tr><td style="padding:3px 0;color:${dot};font-size:18px;width:14px;vertical-align:top">·</td><td style="padding:3px 6px;color:#b0bdcc;font-size:12px">${c}</td></tr>`;
    }).join("");

    const dynRow = s.dynamicSizing ? `
      <div style="margin-top:10px;padding-top:10px;border-top:1px dashed #2a2a42">
        <div style="font-size:10px;color:#a78bfa;font-weight:700;letter-spacing:1px;margin-bottom:6px;text-transform:uppercase">
          Dynamic estimate — ${s.dynamicSizing.confluenceTier.tier} · ${s.dynamicSizing.regimeAdjustment.description} → ${s.dynamicSizing.percentRisk} risk
        </div>
        <table style="width:100%;border-collapse:collapse;font-family:monospace">
          <tr>
            <td style="padding:2px 0;color:#c4b5fd;font-size:14px;font-weight:700">${s.dynamicSizing.positionSize} ${s.dynamicSizing.unit}</td>
            <td style="padding:2px 0;color:#f1f5f9;font-size:14px;font-weight:700">$${s.dynamicSizing.calculatedRisk}</td>
            <td style="padding:2px 0;color:#10b981;font-size:14px;font-weight:700">+$${s.dynamicSizing.tp1Profit}</td>
            <td style="padding:2px 0;color:#34d399;font-size:14px;font-weight:700">+$${s.dynamicSizing.tp2Profit}</td>
          </tr>
        </table>
        <div style="margin-top:4px;font-size:10px;color:#566070">
          This is what execute.mjs would actually size this trade to right now — not the flat 1% above. Doesn't account for today's already-used risk on this specific account.
        </div>
      </div>` : "";

    const sizingSection = s.sizing ? `
    <div style="margin-top:14px;padding-top:12px;border-top:1px solid #2a2a42">
      <div style="font-size:10px;color:#06b6d4;font-weight:700;letter-spacing:1px;margin-bottom:10px;text-transform:uppercase">Position sizing · $${Number(s.sizing.account).toLocaleString()} account · ${s.sizing.riskPct}% risk (baseline)</div>
      <table style="width:100%;border-collapse:collapse;font-family:monospace">
        <tr>
          <td style="padding:4px 0;color:#566070;font-size:11px;text-transform:uppercase;letter-spacing:.5px">Size</td>
          <td style="padding:4px 0;color:#566070;font-size:11px;text-transform:uppercase;letter-spacing:.5px">Dollar risk</td>
          <td style="padding:4px 0;color:#566070;font-size:11px;text-transform:uppercase;letter-spacing:.5px">Profit TP1</td>
          <td style="padding:4px 0;color:#566070;font-size:11px;text-transform:uppercase;letter-spacing:.5px">Profit TP2</td>
        </tr>
        <tr>
          <td style="padding:2px 0;color:#fbbf24;font-size:14px;font-weight:700">${s.sizing.size} ${s.sizing.unit}</td>
          <td style="padding:2px 0;color:#f1f5f9;font-size:14px;font-weight:700">$${s.sizing.dollarRisk}</td>
          <td style="padding:2px 0;color:#10b981;font-size:14px;font-weight:700">+$${s.sizing.tp1Profit}</td>
          <td style="padding:2px 0;color:#34d399;font-size:14px;font-weight:700">+$${s.sizing.tp2Profit}</td>
        </tr>
      </table>
      <div style="margin-top:8px;font-size:11px;color:#566070">
        Margin required — 1:500 <b style="color:#b0bdcc">$${Math.round(s.sizing.ladder[0].margin).toLocaleString()}</b> &nbsp;·&nbsp; 1:1000 <b style="color:#b0bdcc">$${Math.round(s.sizing.ladder[1].margin).toLocaleString()}</b> &nbsp;·&nbsp; 1:2000 <b style="color:#b0bdcc">$${Math.round(s.sizing.ladder[2].margin).toLocaleString()}</b>
      </div>
      ${dynRow}
    </div>` : "";



    const cardConfirms = confirmsBySymbol[s.symbol] || [];
    const cardConfirmButtons = cardConfirms.length ? `
    <div style="margin-top:14px;padding-top:12px;border-top:1px solid #2a2a42">
      <div style="font-size:10px;color:#566070;margin-bottom:8px">Tap to place this setup · confirms re-check live conditions before sending</div>
      ${cardConfirms.map(c => {
        const isDemo = c.accountKey.includes("DEMO");
        const bg = isDemo ? "#1e3a2f" : "#7f1d1d";
        const border = isDemo ? "#34d399" : "#f87171";
        const label = accountLabel(c.accountKey);
        return `<a href="${c.url}" style="display:inline-block;margin:0 6px 6px 0;padding:8px 16px;background:${bg};border:1px solid ${border};border-radius:8px;color:#fff;text-decoration:none;font-weight:700;font-size:12px;font-family:Arial">${label}</a>`;
      }).join("")}
    </div>` : "";

    return `
    <div style="border:1px solid ${isTop ? gradeColor + "55" : "#2a2a42"};border-left:4px solid ${gradeColor};border-radius:10px;padding:18px;margin:12px 0;background:#0f0f1a">
      ${topBadge}${counterWarn}${trendGate}${smtBadge}

      <!-- Header row -->
      <div style="display:flex;justify-content:space-between;align-items:flex-start;margin-bottom:12px">
        <div>
          <div style="font-size:17px;font-weight:800;color:#f1f5f9">${s.name}</div>
          <div style="font-size:12px;color:#566070;margin-top:2px">${s.symbol} · ${s.cls || "—"} · ${now.split(",")[0]}</div>
        </div>
        <div style="display:flex;flex-direction:column;align-items:flex-end;gap:5px">
          <span style="background:${gradeBg};color:${gradeText};border:1px solid ${gradeColor}40;border-radius:20px;padding:4px 14px;font-size:13px;font-weight:800;letter-spacing:.5px">${s.grade} Grade</span>
          ${downgradeNote}
          <div style="display:flex;gap:5px">
            <span style="background:${dirBg[s.direction] || "#1e293b"};color:${dirText[s.direction] || "#94a3b8"};border-radius:20px;font-size:11px;padding:2px 10px;font-weight:700">${s.direction}</span>
            ${taTag}${smtTag}
          </div>
        </div>
      </div>

      <!-- Price levels -->
      <div style="display:grid;grid-template-columns:1fr 1fr 1fr 1fr;gap:8px;margin-bottom:12px">
        <div style="background:#1a1a2e;border-radius:8px;padding:10px;text-align:center">
          <div style="font-size:10px;color:#566070;text-transform:uppercase;letter-spacing:.5px;margin-bottom:4px">Entry</div>
          <div style="font-size:13px;font-weight:700;color:#93c5fd;font-family:monospace">${fmt(s.entry)}</div>
        </div>
        <div style="background:#2a1010;border:1px solid #7f1d1d55;border-radius:8px;padding:10px;text-align:center">
          <div style="font-size:10px;color:#566070;text-transform:uppercase;letter-spacing:.5px;margin-bottom:4px">Stop</div>
          <div style="font-size:13px;font-weight:700;color:#f87171;font-family:monospace">${fmt(s.stop)}</div>
        </div>
        <div style="background:#0d2a1a;border:1px solid #065f4655;border-radius:8px;padding:10px;text-align:center">
          <div style="font-size:10px;color:#566070;text-transform:uppercase;letter-spacing:.5px;margin-bottom:4px">TP1 · ${rr1}R</div>
          <div style="font-size:13px;font-weight:700;color:#10b981;font-family:monospace">${fmt(s.tp1)}</div>
        </div>
        <div style="background:#0a2218;border:1px solid #064e3b55;border-radius:8px;padding:10px;text-align:center">
          <div style="font-size:10px;color:#566070;text-transform:uppercase;letter-spacing:.5px;margin-bottom:4px">TP2 · ${rr2}R</div>
          <div style="font-size:13px;font-weight:700;color:#34d399;font-family:monospace">${fmt(s.tp2)}</div>
        </div>
      </div>

      <!-- Score + confluence -->
      <div style="display:flex;gap:12px;align-items:flex-start">
        <div style="background:#13131e;border:1px solid ${gradeColor}40;border-radius:50%;width:52px;height:52px;display:flex;flex-direction:column;align-items:center;justify-content:center;flex-shrink:0;text-align:center">
          <div style="font-size:20px;font-weight:800;color:${gradeColor};line-height:1">${s.score ?? "—"}</div>
          <div style="font-size:9px;color:#566070;line-height:1;margin-top:2px">/ ${s.maxScore ?? 10}</div>
        </div>
        <div style="flex:1">
          <div style="font-size:10px;color:#fbbf24;font-weight:700;letter-spacing:.5px;text-transform:uppercase;margin-bottom:4px">Confluence</div>
          <table style="border-collapse:collapse;width:100%">${confluenceRows}</table>
        </div>
      </div>

      ${sizingSection}
      ${cardConfirmButtons}
    </div>`;
  }).join("");

  // ---- Macro ticker bar ----
  const macroBar = `
  <div style="background:#13131e;border:1px solid #2a2a42;border-radius:8px;padding:10px 14px;margin:14px 0">
    <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px">
      <div style="font-size:10px;color:#fbbf24;font-weight:700;letter-spacing:1px;text-transform:uppercase">Macro backdrop</div>
      <div style="display:flex;gap:16px;font-family:monospace;font-size:12px;color:#f1f5f9">
        <span style="color:#566070">DXY <b style="color:#f1f5f9">${dxyStr}</b>${macro.dxyProxy ? '<span style="color:#566070;font-size:10px">*</span>' : ""}</span>
        <span style="color:#566070">US10Y <b style="color:#f1f5f9">${yldStr}</b></span>
        <span style="color:#566070">Regime <b style="color:${macroRegime === "Risk-on" ? "#10b981" : macroRegime === "Risk-off" ? "#f87171" : "#fbbf24"}">${macroRegime}</b></span>
      </div>
    </div>
    ${macro.dxyProxy ? `<div style="font-size:10px;color:#566070;margin-top:4px">*DXY is a basket proxy (EUR/JPY/GBP weighted) — tracks direction, not tick-for-tick</div>` : ""}
  </div>`;

  // ---- Grade summary row ----
  const summaryRow = `
  <div style="display:grid;grid-template-columns:repeat(4,1fr);gap:8px;margin:14px 0">
    <div style="background:#13131e;border:1px solid #2a2a42;border-radius:8px;padding:10px;text-align:center">
      <div style="font-size:18px;font-weight:800;color:#10b981">${aPlus}</div>
      <div style="font-size:10px;color:#566070;margin-top:2px">A+ setups</div>
    </div>
    <div style="background:#13131e;border:1px solid #2a2a42;border-radius:8px;padding:10px;text-align:center">
      <div style="font-size:18px;font-weight:800;color:#34d399">${aGrade}</div>
      <div style="font-size:10px;color:#566070;margin-top:2px">A setups</div>
    </div>
    <div style="background:#13131e;border:1px solid #2a2a42;border-radius:8px;padding:10px;text-align:center">
      <div style="font-size:18px;font-weight:800;color:#fbbf24">${bPlus}</div>
      <div style="font-size:10px;color:#566070;margin-top:2px">B+ setups</div>
    </div>
    <div style="background:#13131e;border:1px solid #2a2a42;border-radius:8px;padding:10px;text-align:center">
      <div style="font-size:18px;font-weight:800;color:#f1f5f9">${graded.length}</div>
      <div style="font-size:10px;color:#566070;margin-top:2px">Total graded</div>
    </div>
  </div>`;

  const emailBody = `
  <div style="max-width:640px;margin:0 auto;font-family:Arial,sans-serif;background:#09090f;padding:28px;border-radius:14px;color:#f1f5f9">

    <!-- Header -->
    <div style="text-align:center;border-bottom:1px solid #2a2a42;padding-bottom:18px;margin-bottom:18px">
      <div style="font-size:11px;letter-spacing:3px;color:#fbbf24;font-weight:700;text-transform:uppercase">Kingdom Impact Holdings</div>
      <div style="font-size:24px;color:#f1f5f9;font-weight:800;margin-top:6px">Market Scan &#8212; ${sessionLabel}</div>
      <div style="font-size:12px;color:#566070;margin-top:4px">${now} CST &nbsp;&middot;&nbsp; ${graded.length} assets graded &nbsp;&middot;&nbsp; Faith &middot; Excellence &middot; Impact</div>
    </div>

    ${summaryRow}
    ${macroBar}

    <div style="font-size:12px;color:#566070;margin:10px 0 4px">Setups ranked A+ &#8594; B. TA Verified = real-candle confirmation. Quick = quote-only heuristic.</div>

    ${cards}

    <div style="margin-top:12px;font-size:10px;color:#2a2a42;text-align:center">
      KIH Pro7 &middot; Pre-screen grade only &middot; Not financial advice &middot; Confirm all setups on live chart before entry
    </div>
  </div>`;

  // Wrap in a full HTML document so email clients render the dark design
  // correctly instead of falling back to plain-text or stripping styles.
  return '<!DOCTYPE html>' +
    '<html lang="en"><head>' +
    '<meta charset="UTF-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<meta name="color-scheme" content="dark">' +
    '<meta name="supported-color-schemes" content="dark">' +
    '<title>KIH Pro7 Market Scan</title>' +
    '</head>' +
    '<body style="margin:0;padding:0;background-color:#09090f;font-family:Arial,sans-serif">' +
    '<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="background-color:#09090f">' +
    '<tr><td align="center" style="padding:20px 10px">' +
    emailBody +
    '</td></tr></table></body></html>';
}

async function sendEmail(html, subject) {
  const ok = await sendEmailShared(subject, html);
  if (!ok) console.log("Email send failed (both providers, or missing env).");
  else console.log("Email sent.");
  return ok;
}

// Email a scan board on demand (used by Scan Now when email is requested).
export async function emailScanBoard(macro, setups, label = "On-Demand") {
  const html = fmtEmail(macro, setups, label);
  const top = setups.find(s => !s.unavailable);
  await sendEmail(html, `📊 ${label} Scan — ${top?.grade || ""} ${top?.direction || ""} ${top?.name || "board ready"}`);
  return true;
}

// ---------- SCHEDULED RUNNER ----------
async function loadWatchlist() {
  try {
    const store = getStore("kih-watchlist");
    const saved = await store.get("selected", { type: "json" });
    if (Array.isArray(saved) && saved.length) return saved;
  } catch {}
  return DEFAULT_WATCHLIST;
}

export async function runScan(opts = {}) {
  const hourCST = parseInt(new Date().toLocaleString("en-US", { timeZone: "America/Chicago", hour: "2-digit", hour12: false }));
  const sessionLabel = opts.label || (hourCST < 5 ? "Pre-London" : "Pre-NY Overlap");
  try {
    let watchlist = await loadWatchlist();
    // Optional asset-class filter (e.g. weekend crypto-only when forex is closed).
    if (opts.classes && opts.classes.length) {
      const allow = new Set();
      for (const cls of opts.classes) { const items = ASSET_CLASSES[cls] || []; for (const item of items) { allow.add(item.sym); } }
      const filtered = watchlist.filter(s => allow.has(s));
      // If the saved watchlist has none of the requested class, fall back to all
      // symbols of that class so the scan still produces something useful.
      watchlist = filtered.length ? filtered : [...allow];
    }
    const { macro, setups } = await scanWatchlist(watchlist);
    const html = fmtEmail(macro, setups, sessionLabel);
    const top = setups.find(s => !s.unavailable);
    await sendEmail(html, `📊 ${sessionLabel} Scan — ${top?.grade||""} ${top?.direction||""} ${top?.name||"board ready"}`);
    return { ok: true, count: setups.length };
  } catch (e) {
    console.log("Scan error:", e.message);
    await sendEmail(`<p style="font-family:Arial">Scan ran but hit an error: ${e.message}</p>`, "⚠️ Market Scan — error");
    return { ok: false, error: e.message };
  }
}

// Intraday WATCH scan. Runs the same grading engine through the day, but ONLY
// emails you when a setup meets your grade threshold — so you can leave it
// running on a schedule and only hear from it when something worth a look
// actually appears. Set INTRADAY_MIN_GRADE (default "A") and call from a
// scheduled wrapper at whatever intervals you like.
const GRADE_RANK = { "A+": 0, "A": 1, "B+": 2, "B": 3, "C": 4 };
export async function runIntradayScan(opts = {}) {
  const minGrade = (opts.minGrade || ENV.INTRADAY_MIN_GRADE || "A").toUpperCase();
  const quiet = opts.quiet ?? (ENV.INTRADAY_QUIET !== "no"); // default: only email on a hit
  const maxRank = GRADE_RANK[minGrade] ?? 1;
  const nowCST = new Date().toLocaleString("en-US", { timeZone: "America/Chicago", hour: "2-digit", minute: "2-digit", hour12: true });
  try {
    let watchlist = await loadWatchlist();
    if (opts.classes && opts.classes.length) {
      const allow = new Set();
      for (const cls of opts.classes) { const items = ASSET_CLASSES[cls] || []; for (const item of items) { allow.add(item.sym); } }
      const filtered = watchlist.filter(s => allow.has(s));
      watchlist = filtered.length ? filtered : [...allow];
    }
    const { macro, setups } = await scanWatchlist(watchlist);
    // which setups clear the bar?
    const hits = setups.filter(s => !s.unavailable && (GRADE_RANK[s.grade] ?? 9) <= maxRank);
    if (!hits.length) {
      if (!quiet) await sendEmail(`<p style="font-family:Arial">Intraday scan at ${nowCST} CST — nothing at ${minGrade}+ right now.</p>`, `🔍 Intraday — quiet (${minGrade}+ none)`);
      return { ok: true, hits: 0, scanned: setups.length, minGrade, emailed: !quiet };
    }
    // email only the qualifying board, clearly tagged as an intraday alert
    const html = fmtEmail(macro, hits, `Intraday Alert ${nowCST} CST`);
    const top = hits[0];
    await sendEmail(html, `🔔 Intraday ${top.grade} ${top.direction} ${top.name} — ${minGrade}+ setup spotted`);
    return { ok: true, hits: hits.length, scanned: setups.length, minGrade, emailed: true };
  } catch (e) {
    console.log("Intraday scan error:", e.message);
    return { ok: false, error: e.message };
  }
}

// ============================================================
// INTRADAY WATCH + COMMITTEE VALIDATION + CONFIRM LINKS
// Same quiet/grade-threshold gating as runIntradayScan() above, but when a
// setup clears the bar it ALSO runs the full committee + filter validation
// and stores pending confirms for all 3 accounts (DEMO · LIVE · LIVE_2) —
// you approve via the email link before anything places. This is the ONLY
// scan path that requires your tap; everything else auto-executes on demo.
// ============================================================
export async function runIntradayScanWithValidation(opts = {}) {
  const minGrade = (opts.minGrade || ENV.INTRADAY_MIN_GRADE || "A").toUpperCase();
  const quiet = opts.quiet ?? (ENV.INTRADAY_QUIET !== "no"); // default: only email on a hit
  const maxRank = GRADE_RANK[minGrade] ?? 1;
  const baseUrl = opts.baseUrl || ENV.SITE_URL || ENV.URL || "";
  const nowCST = new Date().toLocaleString("en-US", { timeZone: "America/Chicago", hour: "2-digit", minute: "2-digit", hour12: true });

  try {
    let watchlist = await loadWatchlist();
    if (opts.classes && opts.classes.length) {
      const allow = new Set();
      for (const cls of opts.classes) { const items = ASSET_CLASSES[cls] || []; for (const item of items) { allow.add(item.sym); } }
      const filtered = watchlist.filter(s => allow.has(s));
      watchlist = filtered.length ? filtered : [...allow];
    }
    const { macro, setups } = await scanWatchlist(watchlist);
    // First pass on raw scan grades — cheap way to decide who's even worth
    // running the full committee/filter check on.
    let hits = setups.filter(s => !s.unavailable && (GRADE_RANK[s.grade] ?? 9) <= maxRank);

    if (!hits.length) {
      if (!quiet) await sendEmail(`<p style="font-family:Arial">Intraday scan at ${nowCST} CST — nothing at ${minGrade}+ right now.</p>`, `🔍 Intraday — quiet (${minGrade}+ none)`);
      return { ok: true, hits: 0, scanned: setups.length, minGrade, emailed: !quiet };
    }

    // ---- Committee + filter validation on every candidate hit ----
    // Filters can only downgrade a grade, never upgrade it — so re-checking
    // against minGrade afterward is safe: nothing that failed the raw
    // threshold above can newly qualify here, but a setup that looked like
    // an A at scan time can (and did, in production) turn out to be an F
    // once the filter gate runs. An "intraday alert" implying urgency
    // should never fire for something the committee already rejected.
    await validateAllSetups(hits);
    hits = hits.filter(s => (GRADE_RANK[s.grade] ?? 9) <= maxRank);

    if (!hits.length) {
      if (!quiet) await sendEmail(`<p style="font-family:Arial">Intraday scan at ${nowCST} CST — a setup scored ${minGrade}+ but was filtered out on review (fatal filter or duplicate position). No alert sent.</p>`, `🔍 Intraday — filtered out (${minGrade}+ none survived)`);
      return { ok: true, hits: 0, scanned: setups.length, minGrade, emailed: !quiet, filteredOut: true };
    }

    const top = hits[0];
    const boardHtml = fmtEmail(macro, hits, `Intraday Alert ${nowCST} CST`);
    const verdict = top.filterVerdict || null;
    const filterGradeResult = top.filterGradeResult || null;
    const gradeResolution = top.gradeResolution || null;

    // ---- Store pending confirms — you approve via the email link ----
    const store = getStore("kih-trades");

    const pendingSetup = {
      grade: top.grade,
      scanGrade: top.scanGrade || top.grade,
      symbol: top.symbol,
      cls: top.cls,
      direction: top.direction,
      entry: top.entry,
      stopLoss: top.stop,
      takeProfit: top.tp1,
      riskPct: 1,
      rr1: top.rr1,
      tp1: top.tp1,
      tp2: top.tp2,
      sizing: top.sizing || null,
      gradeResolution: gradeResolution || null
    };

    const accounts = validationAccounts();
    const confirms = [];
    for (const acctKey of accounts) {
      try {
        const c = await storePending(store, pendingSetup, acctKey, baseUrl);
        confirms.push(c);
      } catch (e) {
        console.log(`[intraday-validate] Could not store pending for ${acctKey}: ${e.message}`);
      }
    }

    const gradeForEmail = {
      scanGrade: top.scanGrade || top.grade,
      filterGrade: filterGradeResult?.filterGrade || "—",
      effectiveGrade: top.grade,
      source: gradeResolution?.source || "scan-only"
    };
    const committeeBlock = fmtCommitteeBlock(verdict, gradeForEmail, top);
    const confirmBlock = confirms.length ? fmtConfirmButtons(confirms, top, verdict?.accepted ?? true) : "";

    const fullHtml = boardHtml.replace(
      `<div style="margin-top:16px;padding:14px;background:#13131e;border-radius:8px;font-size:12px;color:#b0bdcc">`,
      `${committeeBlock}${confirmBlock}<div style="margin-top:16px;padding:14px;background:#13131e;border-radius:8px;font-size:12px;color:#b0bdcc">`
    );

    const accepted = verdict?.accepted ?? true;
    const subjectFlag = accepted ? "✅" : "⚠️";
    const subject = `${subjectFlag} Intraday ${top.grade} ${top.direction} ${top.symbol} — ${minGrade}+ spotted · ${confirms.length} confirm links`;

    await sendEmail(fullHtml, subject);

    return {
      ok: true, hits: hits.length, scanned: setups.length, minGrade,
      validated: true, topSetup: top.symbol, effectiveGrade: top.grade,
      filterVerdict: verdict?.summary,
      confirmed: confirms.map(c => ({ accountKey: c.accountKey, key: c.key }))
    };
  } catch (e) {
    console.log("Intraday scan error:", e.message);
    return { ok: false, error: e.message };
  }
}

// ============================================================
// SCAN VALIDATION RUNNER
// Runs after every scheduled scan. Takes the top-graded setup,
// passes it through the full committee + filter stack, then sends
// ONE email with:
//   · Scan board (all assets graded)
//   · Committee verdict (filter dashboard)
//   · 3 confirm links — DEMO · LIVE · LIVE_2
//
// You tap the link for the account you want to place on.
// The confirm-trade endpoint re-checks quality at tap time before
// placing anything.
//
// Called by scan-london.mjs and scan-ny.mjs in place of runScan().
// ============================================================

// Account keys for the 3 confirm links.
// Override via env SCAN_VALIDATE_ACCOUNTS (comma-separated) if your
// key names differ. Defaults match your GatesFX multi-account setup.
function validationAccounts() {
  const env = ENV.SCAN_VALIDATE_ACCOUNTS;
  if (env) return env.split(",").map(s => s.trim()).filter(Boolean);
  return ["GATESFX_DEMO", "GATESFX_LIVE", "GATESFX_LIVE_2"];
}

// Label for a confirm link button based on account key
function accountLabel(key) {
  const k = String(key).toUpperCase();
  if (k.includes("LIVE_2")) return "🔴 LIVE 2";
  if (k.includes("LIVE"))   return "🔴 LIVE";
  if (k.includes("DEMO"))   return "🟢 DEMO";
  return key;
}

// Store a pending setup for one account in the blob store.
// Returns the confirm URL for that account.
// Build a compact HTML recap of the scan setup for inclusion in the fill email.
// Uses only data already present on the setup object — no extra API calls.
function fmtScanCard(setup) {
  const gc = { "A+": "#10b981", "A": "#34d399", "B+": "#fbbf24", "B": "#f87171", "C": "#94a3b8", "F": "#ef4444" };
  const gcBg = { "A+": "#064e3b", "A": "#065f46", "B+": "#78350f", "B": "#7f1d1d", "C": "#1e293b", "F": "#450a0a" };
  const gcText = { "A+": "#6ee7b7", "A": "#34d399", "B+": "#fbbf24", "B": "#f87171", "C": "#94a3b8", "F": "#fca5a5" };
  const gradeColor = gc[setup.grade] || "#94a3b8";
  const dirBg = setup.direction === "Long" ? "#1e3a5f" : "#4a1942";
  const dirText = setup.direction === "Long" ? "#93c5fd" : "#f0abfc";

  const bullets = (setup.confluence || [])
    .slice(0, 8)
    .map(b => `<li style="padding:2px 0;color:#b0bdcc;font-size:12px">${b}</li>`)
    .join("");

  const levels = [
    ["Entry", setup.entry],
    ["Stop Loss", setup.stop ?? setup.stopLoss],
    ["TP1", setup.tp1 ?? setup.takeProfit],
    ["TP2", setup.tp2 ?? "—"],
    ["R:R", setup.rr1 ? `1:${setup.rr1}` : "—"],
    ["Score", setup.score != null ? `${setup.score}/${setup.maxScore ?? 10}` : "—"],
  ].map(([k, v]) =>
    `<div style="display:flex;justify-content:space-between;padding:4px 0;border-bottom:1px solid #2a2a42">
       <span style="color:#566070;font-size:12px">${k}</span>
       <span style="color:#f1f5f9;font-size:12px;font-weight:700;font-family:monospace">${v ?? "—"}</span>
     </div>`
  ).join("");

  return `
  <div style="border:1px solid #2a2a42;border-left:4px solid ${gradeColor};border-radius:8px;padding:14px;margin-top:16px;background:#0f0f1a">
    <div style="font-size:10px;letter-spacing:2px;color:#566070;text-transform:uppercase;margin-bottom:8px">Original Scan Setup</div>
    <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px">
      <div style="font-size:15px;font-weight:800;color:#f1f5f9">${setup.symbol} <span style="font-size:12px;color:#566070">${setup.cls || ""}</span></div>
      <div style="display:flex;gap:6px;align-items:center">
        <span style="background:${gcBg[setup.grade] || "#1e293b"};color:${gcText[setup.grade] || "#94a3b8"};border:1px solid ${gradeColor}40;border-radius:20px;padding:3px 12px;font-size:12px;font-weight:800">${setup.grade}</span>
        <span style="background:${dirBg};color:${dirText};border-radius:20px;font-size:11px;padding:2px 10px;font-weight:700">${setup.direction}</span>
      </div>
    </div>
    ${levels}
    ${bullets ? `<ul style="margin:10px 0 0;padding-left:16px">${bullets}</ul>` : ""}
  </div>`;
}

async function storePending(store, setup, accountKey, baseUrl) {
  const { setupKey } = await import("./_exec-guardrails.mjs");
  const dateStr = new Date().toISOString().slice(0, 10);
  const key = `${setupKey(setup, dateStr)}:${accountKey}`;
  const scanCard = fmtScanCard(setup);
  const pending = { ...setup, accountKey, grade: setup.grade, scanGrade: setup.grade, scanCard };
  await store.setJSON(`pending:${key}`, pending);
  return {
    key,
    accountKey,
    url: `${baseUrl}/.netlify/functions/confirm-trade?key=${encodeURIComponent(key)}`
  };
}

// Format the committee verdict section of the email.
// `setup` is REQUIRED for the header label — this block is always injected
// right before the email's closing footer (after every card, including any
// "data unavailable" ones), so without an explicit symbol/direction label
// here it's visually indistinguishable from belonging to whichever setup
// happens to render last. This is a labeling fix, not a data fix: the block
// has always been the TOP PICK's committee result, it just didn't say so.
function fmtCommitteeBlock(verdict, gradeResult, setup) {
  if (!verdict) return "";
  const accepted = verdict.accepted;
  const headerColor = accepted ? "#34d399" : "#f87171";
  const fc = verdict.filterCount || {};
  const setupLabel = setup
    ? `<div style="font-size:11px;color:#7c8fa3;letter-spacing:.3px;margin-bottom:4px;text-transform:uppercase">Committee review — ${setup.symbol} ${setup.direction} (Top Pick)</div>`
    : "";

  const rows = (verdict.dashboard || []).map(f => {
    if (f.enabled === false) {
      return `<tr style="opacity:0.4">
        <td style="padding:3px 8px;color:#566070">⬜</td>
        <td style="padding:3px 8px;color:#566070;font-size:11px">${f.group || ""}</td>
        <td style="padding:3px 8px;color:#566070">${f.name}</td>
        <td style="padding:3px 8px;color:#566070" colspan="2">disabled</td>
      </tr>`;
    }
    const icon = f.passed ? "✅" : "🚫";
    const color = f.passed ? "#34d399" : "#f87171";
    return `<tr>
      <td style="padding:3px 8px">${icon}</td>
      <td style="padding:3px 8px;color:#7c8fa3;font-size:11px">${f.group || ""}</td>
      <td style="padding:3px 8px;color:#c5cfdd">${f.name}</td>
      <td style="padding:3px 8px;color:#7c8fa3;font-size:11px">${f.threshold || "—"}</td>
      <td style="padding:3px 8px;color:${color};font-size:11px">${f.reason || ""}</td>
    </tr>`;
  }).join("");

  const gradeRow = gradeResult
    ? `<div style="margin-top:8px;padding:8px;background:#0f0f1a;border-radius:6px;font-size:12px;color:#b0bdcc">
        <b style="color:#fbbf24">Grade resolution:</b>
        Scan <b style="color:#fff">${gradeResult.scanGrade || "?"}</b>
        → Filter <b style="color:#fff">${gradeResult.filterGrade || "?"}</b>
        → Effective <b style="color:${gradeResult.effectiveGrade === "F" ? "#f87171" : gradeResult.effectiveGrade === "A+" ? "#10b981" : "#fbbf24"}">${gradeResult.effectiveGrade || "?"}</b>
        <span style="color:#566070"> · ${gradeResult.source || ""}</span>
      </div>`
    : "";

  return `
  <div style="border:1px solid #2a2a42;border-left:4px solid ${headerColor};border-radius:8px;padding:14px;margin:14px 0;background:#0f0f1a">
    ${setupLabel}
    <div style="font-weight:700;color:${headerColor};font-size:14px;margin-bottom:6px">
      ${accepted ? "✅ COMMITTEE APPROVED" : "🚫 COMMITTEE FLAGGED"} — ${verdict.summary || ""}
    </div>
    <div style="font-size:11px;color:#566070;margin-bottom:8px">
      ${fc.run ?? 0} filters active · ${fc.passed ?? 0} passed · ${fc.failed ?? 0} failed · ${fc.disabled ?? 0} disabled
    </div>
    <table style="width:100%;border-collapse:collapse;font-family:monospace;font-size:12px">
      <thead>
        <tr style="border-bottom:1px solid #2a2a42">
          <th style="padding:3px 8px;text-align:left;color:#7c8fa3;font-weight:400"> </th>
          <th style="padding:3px 8px;text-align:left;color:#7c8fa3;font-weight:400">Group</th>
          <th style="padding:3px 8px;text-align:left;color:#7c8fa3;font-weight:400">Filter</th>
          <th style="padding:3px 8px;text-align:left;color:#7c8fa3;font-weight:400">Threshold</th>
          <th style="padding:3px 8px;text-align:left;color:#7c8fa3;font-weight:400">Result</th>
        </tr>
      </thead>
      <tbody>${rows}</tbody>
    </table>
    ${gradeRow}
  </div>`;
}

// Format the 3-button confirm block
function fmtConfirmButtons(confirms, setup, accepted) {
  const gc = { "A+": "#10b981", "A": "#34d399", "B+": "#fbbf24", "B": "#f87171", "C": "#94a3b8", "F": "#6b7280" };
  const gradeColor = gc[setup.grade] || "#fbbf24";

  const note = accepted
    ? `<p style="font-size:12px;color:#b0bdcc;margin:0 0 12px">Committee approved. Tap the account you want to place on. Each confirm re-checks live conditions before sending the order.</p>`
    : `<p style="font-size:12px;color:#f87171;margin:0 0 12px">⚠️ Committee flagged this setup. Links are still active so you can override — but review the filter results above first.</p>`;

  const buttons = confirms.map(c => {
    const isLive = c.accountKey.includes("LIVE");
    const bg = isLive ? "#7f1d1d" : "#1e3a2f";
    const border = isLive ? "#f87171" : "#34d399";
    const label = accountLabel(c.accountKey);
    return `<a href="${c.url}" style="display:inline-block;margin:6px;padding:12px 24px;background:${bg};border:2px solid ${border};border-radius:8px;color:#fff;text-decoration:none;font-weight:700;font-size:14px;font-family:Arial">${label}</a>`;
  }).join("");

  return `
  <div style="border:1px solid #2a2a42;border-radius:8px;padding:16px;margin:14px 0;background:#13131e;text-align:center">
    <div style="font-size:13px;font-weight:700;color:#fff;margin-bottom:4px">
      PLACE THIS TRADE — <span style="color:${gradeColor}">${setup.grade}</span> ${setup.direction} ${setup.symbol} @ ${setup.entry}
    </div>
    <div style="font-size:12px;color:#7c8fa3;margin-bottom:12px">Stop ${setup.stop} · TP1 ${setup.tp1} · R:R ${setup.rr1}:1</div>
    ${note}
    <div>${buttons}</div>
    <div style="margin-top:10px;font-size:11px;color:#566070">Each link shows a confirmation screen before placing · Can be tapped again to place another order</div>
  </div>`;
}

export async function runScanWithValidation(opts = {}) {
  const hourCST = parseInt(new Date().toLocaleString("en-US", { timeZone: "America/Chicago", hour: "2-digit", hour12: false }));
  const sessionLabel = opts.label || (hourCST < 9 ? "Pre-London" : "Pre-NY Overlap");
  const baseUrl = opts.baseUrl || ENV.SITE_URL || ENV.URL || "";

  try {
    // ---- 1. Scan ----
    let watchlist = await loadWatchlist();
    if (opts.classes && opts.classes.length) {
      const allow = new Set();
      for (const cls of opts.classes) { const items = ASSET_CLASSES[cls] || []; for (const item of items) { allow.add(item.sym); } }
      const filtered = watchlist.filter(s => allow.has(s));
      watchlist = filtered.length ? filtered : [...allow];
    }
    const { macro, setups } = await scanWatchlist(watchlist);

    // ---- 2. Committee + filter validation — runs for EVERY graded setup,
    // BEFORE the board HTML is built, so every card badge reflects the true
    // effective grade rather than the raw scan-time grade.
    await validateAllSetups(setups);
    const top = setups.find(s => !s.unavailable);

    // Base scan board email — built AFTER validation so every card badge
    // reflects the true effective grade.
    const boardHtml = fmtEmail(macro, setups, sessionLabel);

    if (!top) {
      await sendEmail(boardHtml, `📊 ${sessionLabel} Scan — no actionable setups`);
      return { ok: true, count: setups.length, validated: false, reason: "no-top-setup" };
    }

    const verdict = top.filterVerdict || null;
    const filterGradeResult = top.filterGradeResult || null;
    const gradeResolution = top.gradeResolution || null;

    // ---- 3. Store pending confirms for each account ----
    const store = getStore("kih-trades");

    // Build the normalized setup for pending storage (same shape execute.mjs expects)
    const pendingSetup = {
      grade:      top.grade,
      scanGrade:  top.scanGrade || top.grade,
      symbol:     top.symbol,
      cls:        top.cls,
      direction:  top.direction,
      entry:      top.entry,
      stopLoss:   top.stop,
      takeProfit: top.tp1,
      riskPct:    1,          // default 1% — confirm-trade will resize per account balance
      rr1:        top.rr1,
      tp1:        top.tp1,
      tp2:        top.tp2,
      sizing:     top.sizing || null,
      gradeResolution: gradeResolution || null
    };

    const accounts = validationAccounts();
    const confirms = [];
    for (const acctKey of accounts) {
      try {
        const c = await storePending(store, pendingSetup, acctKey, baseUrl);
        confirms.push(c);
      } catch (e) {
        console.log(`[scan-validate] Could not store pending for ${acctKey}: ${e.message}`);
      }
    }

    // ---- 4. Build and send the combined email ----
    const gradeForEmail = {
      scanGrade: top.scanGrade || top.grade,
      filterGrade: filterGradeResult?.filterGrade || "—",
      effectiveGrade: top.grade,
      source: gradeResolution?.source || "scan-only"
    };

    const committeeBlock = fmtCommitteeBlock(verdict, gradeForEmail, top);
    const confirmBlock   = confirms.length ? fmtConfirmButtons(confirms, top, verdict?.accepted ?? true) : "";

    const fullHtml = boardHtml.replace(
      // Inject committee block + confirm buttons just before the closing wrapper div
      `<div style="margin-top:16px;padding:14px;background:#13131e;border-radius:8px;font-size:12px;color:#b0bdcc">`,
      `${committeeBlock}${confirmBlock}<div style="margin-top:16px;padding:14px;background:#13131e;border-radius:8px;font-size:12px;color:#b0bdcc">`
    );

    const accepted = verdict?.accepted ?? true;
    const subjectFlag = accepted ? "✅" : "⚠️";
    const subject = `${subjectFlag} ${sessionLabel} — ${top.grade} ${top.direction} ${top.symbol} · ${confirms.length} confirm links`;

    await sendEmail(fullHtml, subject);

    return {
      ok: true,
      count: setups.length,
      validated: true,
      topSetup: top.symbol,
      effectiveGrade: top.grade,
      filterVerdict: verdict?.summary,
      confirmed: confirms.map(c => ({ accountKey: c.accountKey, key: c.key }))
    };

  } catch (e) {
    console.log("[scan-validate] Error:", e.message);
    await sendEmail(`<p style="font-family:Arial">Scan validation error: ${e.message}</p>`, `⚠️ ${sessionLabel} Scan — error`);
    return { ok: false, error: e.message };
  }
}

// ============================================================
// SCAN + VALIDATE + AUTO-DEMO RUNNER
// Used by the scheduled session scans (London/NY) and the on-demand
// panel. Runs the scan, runs committee + filter validation on the top
// setup for visibility in the email, then auto-places it on the DEMO
// account ONLY — no confirm link, no tap required. execute.mjs runs its
// OWN fresh live trade-quality re-check right before placing (same gate
// every other execution path goes through), so this is a briefing email
// with an automatic demo fill attached, not a second independent
// approval step. Live accounts are never touched by this path — only
// intraday-watch generates LIVE confirm links.
// ============================================================
export async function runScanValidatedAuto(opts = {}) {
  const hourCST = parseInt(new Date().toLocaleString("en-US", { timeZone: "America/Chicago", hour: "2-digit", hour12: false }));
  const sessionLabel = opts.label || (hourCST < 9 ? "Pre-London" : "Pre-NY Overlap");
  const baseUrl = opts.baseUrl || ENV.SITE_URL || ENV.URL || "";
  const demoAccountKey = ENV.SCAN_DEMO_ACCOUNT || "GATESFX_DEMO";

  try {
    // ---- 1. Scan ----
    let watchlist = await loadWatchlist();
    if (opts.classes && opts.classes.length) {
      const allow = new Set();
      for (const cls of opts.classes) { const items = ASSET_CLASSES[cls] || []; for (const item of items) { allow.add(item.sym); } }
      const filtered = watchlist.filter(s => allow.has(s));
      watchlist = filtered.length ? filtered : [...allow];
    }
    const { macro, setups } = await scanWatchlist(watchlist);

    // ---- 2. Committee + filter validation — runs for EVERY graded setup,
    // not just the top pick, and BEFORE the board HTML is built. This is
    // what keeps each card's badge honest: a setup that fails a fatal
    // filter is stamped "F" right here, so it can never reach the email
    // still wearing its raw scan-time letter grade. Setups are re-ranked
    // afterward, so "top" below is already the best *post-filter* setup —
    // no separate fallback/promotion re-run is needed.
    await validateAllSetups(setups);
    let top = setups.find(s => !s.unavailable);

    // Base scan board email — built AFTER validation so every card badge
    // reflects the true effective grade.
    const boardHtml = fmtEmail(macro, setups, sessionLabel);

    if (!top) {
      await sendEmail(boardHtml, `📊 ${sessionLabel} Scan — no actionable setups`);
      return { ok: true, count: setups.length, validated: false, reason: "no-top-setup" };
    }

    const verdict = top.filterVerdict || null;
    const filterGradeResult = top.filterGradeResult || null;
    const gradeResolution = top.gradeResolution || null;
    const confluenceResult = { score: filterGradeResult?.adjustedScore ?? top.score };

    // ---- 3. Auto-place on DEMO only. No confirm link, no LIVE involvement. ----
    const demoSetup = {
      grade: top.grade,
      scanGrade: top.scanGrade || top.grade,
      symbol: top.symbol,
      cls: top.cls,
      direction: top.direction,
      entry: top.entry,
      stopLoss: top.stop,
      takeProfit: top.tp1,
      tp1: top.tp1,
      tp2: top.tp2,
      riskPct: 1,
      ...(opts.overrideLot ? { size: opts.overrideLot } : {}),
      rr1: top.rr1,
      sizing: top.sizing || null,
      accountKey: demoAccountKey,
      gradeResolution: gradeResolution || null,
      taVerified: top.taVerified || false,
      trendGateApplied: top.trendGateApplied || false,
    };

    // Skip auto-execute when the committee rejected the trade, OR when the
    // setup's grade is below the demo auto-exec floor (default: A+/A only —
    // B+/B/C setups never reach execute.mjs for auto-placement), OR when
    // this instrument's market is closed (weekend) — attempting either a
    // bracket or entry-only order against a closed session just returns a
    // confusing broker rejection, so we skip it cleanly up front instead.
    let execResult = null;
    const gradeOk = demoAutoExecGradeOk(demoSetup.grade);
    const marketStatus = isMarketOpen(demoSetup.cls);
    if (verdict?.accepted !== false && gradeOk && marketStatus.open) {
      try {
        const r = await fetch(`${baseUrl}/.netlify/functions/execute`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            symbol: demoSetup.symbol,
            direction: demoSetup.direction,
            entryPrice: demoSetup.entry,
            stopLossPrice: demoSetup.stopLoss,
            targetPrice: demoSetup.takeProfit,
            grade: demoSetup.grade,
            confluenceScore: confluenceResult?.score ?? 60,
            accountKey: demoSetup.accountKey,
            riskPct: demoSetup.riskPct || 1,
            email: "no",
          })
        });
        execResult = await r.json();
      } catch (e) {
        console.log(`[scan-validate-auto] Demo execute call failed: ${e.message}`);
        execResult = { ok: false, error: e.message };
      }
    }
    if (execResult === null) {
      if (!marketStatus.open) { demoSetup._marketClosed = true; demoSetup._marketClosedReason = marketStatus.reason; }
      else if (!gradeOk) demoSetup._gradeSkipped = true; // skipped: below auto-exec grade floor
      else demoSetup._verdictRejected = true;             // skipped: committee rejection
    }

    // ---- 4. Build and send ONE email — board + committee + demo result, no buttons ----
    const gradeForEmail = {
      scanGrade: top.scanGrade || top.grade,
      filterGrade: filterGradeResult?.filterGrade || "—",
      effectiveGrade: top.grade,
      source: gradeResolution?.source || "scan-only"
    };
    const committeeBlock = fmtCommitteeBlock(verdict, gradeForEmail, top);
    const demoResultBlock = fmtDemoAutoBlock(execResult, demoSetup);

    const fullHtml = boardHtml.replace(
      `<div style="margin-top:16px;padding:14px;background:#13131e;border-radius:8px;font-size:12px;color:#b0bdcc">`,
      `${committeeBlock}${demoResultBlock}<div style="margin-top:16px;padding:14px;background:#13131e;border-radius:8px;font-size:12px;color:#b0bdcc">`
    );

    const accepted = verdict?.accepted ?? true;
    const subjectFlag = accepted ? "✅" : "⚠️";
    const subject = `${subjectFlag} ${sessionLabel} — ${top.grade} ${top.direction} ${top.symbol} · demo auto`;

    await sendEmail(fullHtml, subject);

    return {
      ok: true,
      count: setups.length,
      validated: true,
      topSetup: top.symbol,
      effectiveGrade: top.grade,
      filterVerdict: verdict?.summary,
      demoExecution: execResult ?? (demoSetup._marketClosed
        ? { ok: false, skipped: true, reason: "market-closed", detail: demoSetup._marketClosedReason }
        : null)
    };

  } catch (e) {
    console.log("[scan-validate-auto] Error:", e.message);
    await sendEmail(`<p style="font-family:Arial">Scan validation error: ${e.message}</p>`, `⚠️ ${sessionLabel} Scan — error`);
    return { ok: false, error: e.message };
  }
}

// Format the auto-demo execution result block (replaces the 3-button confirm
// block on paths that don't need a human tap).
function fmtDemoAutoBlock(execResult, setup) {
  let statusLine, color;

  // Market closed (weekend) for this instrument's asset class — auto-execute
  // was intentionally skipped rather than attempted against a closed
  // session. Show a neutral info line, not a failure warning.
  if (execResult === null && setup?._marketClosed) {
    statusLine = `🌙 Auto-execute skipped — ${setup._marketClosedReason || "market closed"}`;
    color = "#566070";

  // Grade below the demo auto-exec floor — auto-execute was intentionally
  // skipped. Show a neutral info line, not a failure warning.
  } else if (execResult === null && setup?._gradeSkipped) {
    statusLine = `⏭️ Auto-execute skipped — grade ${setup.grade} below demo auto-exec floor (${DEMO_AUTOEXEC_MIN_GRADE})`;
    color = "#566070";

  // Committee rejected the trade — auto-execute was intentionally skipped.
  // Show a neutral info line, not a failure warning.
  } else if (execResult === null && setup?._verdictRejected) {
    statusLine = "⏭️ Auto-execute skipped — committee rejected this setup";
    color = "#566070";
  } else if (execResult?.skippedRejected) {
    statusLine = "⏭️ Auto-execute skipped — committee rejected this setup";
    color = "#566070";

  // Flat success shape from execute.mjs (single-account direct path)
  } else if (execResult?.ok === true && execResult?.orderId) {
    statusLine = `✅ Placed on DEMO (${execResult.accountKey ?? "demo"}) · size ${execResult.sizePlaced ?? "—"} · order ${execResult.orderId}`;
    color = "#34d399";
    if (execResult.enteredWithoutSL) {
      const slOk = execResult.slAttachedAfterFallback?.ok;
      statusLine += slOk
        ? " · ℹ️ SL/TP attached via follow-up (session blocked bracket entry)"
        : ` · 🚨 UNPROTECTED — ${execResult.warning || "stop-loss attach failed after entry"}`;
      if (!slOk) color = "#f87171";
    }

  // Hard failure
  } else if (!execResult || execResult.ok === false) {
    const code = execResult?.error;
    const detail = execResult?.reason;
    const suffix = code && detail ? `: ${code} — ${detail}`
                 : (code || detail) ? `: ${code || detail}`
                 : "";
    statusLine = `⚠️ Demo auto-execute call failed${suffix}`;
    color = "#f87171";

  // Nested shape from multi-account confirm path
  } else {
    const result = execResult?.results?.[0] || null;
    const placement = result?.placements?.[0] || null;
    const skipped = placement?.status === "skipped" || result?.status === "skipped";
    if (skipped) {
      const reason = placement?.reason || result?.reason || "instrument not found on demo account";
      statusLine = `⚠️ Demo skipped — ${reason}`;
      color = "#fbbf24";
    } else if (placement?.status === "placed") {
      statusLine = `✅ Placed on DEMO (${placement.accountKey}) · size ${placement.sizePlaced ?? "—"} · order ${placement.orderId ?? "—"}`;
      color = "#34d399";
    } else if (placement?.status === "confirm-requested") {
      statusLine = "✉️ DEMO requires confirm per current grade/mode settings — check your inbox.";
      color = "#fbbf24";
    } else if (placement?.status) {
      statusLine = `ℹ️ DEMO status: ${placement.status}${placement.reason ? " — " + placement.reason : ""}`;
      color = "#7c8fa3";
    } else if (result?.status) {
      statusLine = `ℹ️ ${result.status}${result.reason ? " — " + result.reason : ""}`;
      color = "#7c8fa3";
    } else {
      statusLine = "ℹ️ No demo execution result returned.";
      color = "#7c8fa3";
    }
  }

  return `
  <div style="border:1px solid #2a2a42;border-radius:8px;padding:12px;margin:10px 0;background:#0f0f1a;text-align:center">
    <div style="font-size:12px;font-weight:700;color:${color}">${statusLine}</div>
    <div style="font-size:11px;color:#566070;margin-top:4px">Demo executes automatically · Live accounts are never touched by this email</div>
  </div>`;
}

// ============================================================
// SCAN + VALIDATE + AUTO-DEMO + LIVE LINK RUNNER
// Used by all scheduled session scans (London, NY, Crypto Weekend, Sunday Reopen)
// and the on-demand panel. Runs the scan, runs committee + filter validation on the
// top setup for visibility in the email, then auto-places it on DEMO (no tap needed),
// but ALSO generates a pending LIVE confirm link and includes it in the same email.
// So one email has:
//   · Scan board + committee dashboard
//   · "Demo auto-placed ✅"
//   · "LIVE: tap to place" button (you approve via the link if you want live)
//
// This is the "normal" briefing path: you always get the live option in the same
// email you see the board on, and demo runs automatically while you decide on live.
// ============================================================
export async function runScanValidatedWithLiveLink(opts = {}) {
  const hourCST = parseInt(new Date().toLocaleString("en-US", { timeZone: "America/Chicago", hour: "2-digit", hour12: false }));
  const sessionLabel = opts.label || (hourCST < 9 ? "Pre-London" : "Pre-NY Overlap");
  const baseUrl = opts.baseUrl || ENV.SITE_URL || ENV.URL || "";
  const demoAccountKey = ENV.SCAN_DEMO_ACCOUNT || "GATESFX_DEMO";

  // Hoisted so the catch block below can still return/email the board even
  // if something fails AFTER it's built (e.g. blob store hiccup, execute
  // call failing) — this is what previously caused "email sent but nothing
  // shows on the panel": an error thrown after boardHtml existed skipped
  // straight to a generic text-only error email with no reportHtml at all.
  let macro = null, setups = [], boardHtml = null;

  try {
    // ---- 1. Scan ----
    // opts.symbols (from panel "TA+Order-Flow Scan" button): use directly — the user picked these.
    // opts.classes: filter saved watchlist by asset class.
    // Neither: fall back to full saved watchlist.
    let watchlist;
    if (opts.symbols && opts.symbols.length) {
      watchlist = opts.symbols.filter(s => ASSET_LOOKUP[s]);
      if (!watchlist.length) watchlist = await loadWatchlist();
    } else {
      watchlist = await loadWatchlist();
      if (opts.classes && opts.classes.length) {
        const allow = new Set();
        for (const cls of opts.classes) { const items = ASSET_CLASSES[cls] || []; for (const item of items) { allow.add(item.sym); } }
        const filtered = watchlist.filter(s => allow.has(s));
        watchlist = filtered.length ? filtered : [...allow];
      }
    }
    ({ macro, setups } = await scanWatchlist(watchlist));

    // ---- 2. Committee + filter validation — runs for EVERY graded setup,
    // BEFORE the board or any confirm-link snapshot is built. This is what
    // keeps card badges honest: a setup that fails a fatal filter is
    // stamped "F" right here, so it can never reach the email still
    // wearing its raw scan-time letter grade. Setups are re-ranked
    // afterward, so picking "top" below already gets the best *post-filter*
    // setup — no separate fallback/promotion re-run is needed.
    await validateAllSetups(setups);
    let top = setups.find(s => !s.unavailable);

    // ---- 2b. Store DEMO + LIVE confirm links for EVERY graded setup ----
    // Not just the top pick -- each card on the board gets its own tap-to-place
    // links so you can act on any setup, not only the auto-selected one.
    // These are cheap (no committee re-run) since confirm-trade.mjs already
    // re-checks live conditions fresh at confirm-time regardless. Grades here
    // are already the true post-filter grade from validateAllSetups above.
    const allConfirmsBySymbol = {};
    try {
  const getStoreEarly = getStore; // was: await import("@netlify/blobs")
      const earlyStore = getStoreEarly("kih-trades");
      const earlyLiveAccounts = (ENV.SCAN_VALIDATE_ACCOUNTS || "GATESFX_LIVE,GATESFX_LIVE_2")
        .split(",").map(s => s.trim()).filter(s => s.includes("LIVE"));
      for (const s of setups) {
        if (s.unavailable) continue;
        const cardSetup = {
          grade: s.grade,
          scanGrade: s.scanGrade || s.grade,
          symbol: s.symbol,
          cls: s.cls,
          direction: s.direction,
          entry: s.entry,
          stopLoss: s.stop,
          takeProfit: s.tp1,
          tp1: s.tp1,
          tp2: s.tp2,
          riskPct: 1,
          rr1: s.rr1,
          sizing: s.sizing || null,
        };
        const links = [];
        try {
          links.push(await storePending(earlyStore, cardSetup, demoAccountKey, baseUrl));
        } catch (e) {
          console.log(`[scan-validate-live] Could not store demo pending for ${s.symbol}: ${e.message}`);
        }
        for (const acctKey of earlyLiveAccounts) {
          try {
            links.push(await storePending(earlyStore, cardSetup, acctKey, baseUrl));
          } catch (e) {
            console.log(`[scan-validate-live] Could not store pending for ${s.symbol} -> ${acctKey}: ${e.message}`);
          }
        }
        if (links.length) allConfirmsBySymbol[s.symbol] = links;
      }
    } catch (e) {
      console.log(`[scan-validate-live] Per-setup confirm link generation failed: ${e.message}`);
    }

    // Base scan board email — built AFTER validation so every card badge
    // reflects the true effective grade.
    boardHtml = fmtEmail(macro, setups, sessionLabel, allConfirmsBySymbol);

    if (!top) {
      await sendEmail(boardHtml, `📊 ${sessionLabel} Scan — no actionable setups`);
      return { ok: true, count: setups.length, validated: false, reason: "no-top-setup", macro, setups, reportHtml: boardHtml };
    }

    const verdict = top.filterVerdict || null;
    const filterGradeResult = top.filterGradeResult || null;
    const gradeResolution = top.gradeResolution || null;
    const confluenceResult = { score: filterGradeResult?.adjustedScore ?? top.score };

    // ---- 3. Auto-place on DEMO + store LIVE confirms (no auto-placement, you tap the link) ----
    const demoSetup = {
      grade: top.grade,
      scanGrade: top.scanGrade || top.grade,
      symbol: top.symbol,
      cls: top.cls,
      direction: top.direction,
      entry: top.entry,
      stopLoss: top.stop,
      takeProfit: top.tp1,
      tp1: top.tp1,
      tp2: top.tp2,
      riskPct: 1,
      rr1: top.rr1,
      sizing: top.sizing || null,
      accountKey: demoAccountKey,
      gradeResolution: gradeResolution || null,
      taVerified: top.taVerified || false,
      trendGateApplied: top.trendGateApplied || false,
    };

    // Skip auto-execute when the committee rejected the trade (duplicate signal,
    // fatal filter failure, grade F), OR when the setup's grade is below the
    // demo auto-exec floor (default: A+/A only — B+/B/C setups never reach
    // execute.mjs for auto-placement), OR when this instrument's market is
    // closed (weekend) — a bracket or entry-only order against a closed
    // session just comes back as a confusing broker rejection, so skip it
    // up front instead. The confirm buttons still appear on every card
    // either way, so you can always override manually once the market
    // reopens (or place crypto instead, which trades through the weekend).
    let execResult = null;
    const gradeOk = demoAutoExecGradeOk(demoSetup.grade);
    const marketStatus = isMarketOpen(demoSetup.cls);
    if (verdict?.accepted !== false && gradeOk && marketStatus.open) {
      try {
        const r = await fetch(`${baseUrl}/.netlify/functions/execute`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            symbol: demoSetup.symbol,
            direction: demoSetup.direction,
            entryPrice: demoSetup.entry,
            stopLossPrice: demoSetup.stopLoss,
            targetPrice: demoSetup.takeProfit,
            grade: demoSetup.grade,
            confluenceScore: confluenceResult?.score ?? 60,
            accountKey: demoSetup.accountKey,
            riskPct: demoSetup.riskPct || 1,
            email: "no",
          })
        });
        execResult = await r.json();
      } catch (e) {
        console.log(`[scan-validate-live] Demo execute call failed: ${e.message}`);
        execResult = { ok: false, error: e.message };
      }
    }
    if (execResult === null) {
      if (!marketStatus.open) { demoSetup._marketClosed = true; demoSetup._marketClosedReason = marketStatus.reason; }
      else if (!gradeOk) demoSetup._gradeSkipped = true; // skipped: below auto-exec grade floor
      else demoSetup._verdictRejected = true;             // skipped: committee rejection
    }

    // ---- 4. Store DEMO + LIVE confirm links ----
    // Always store a DEMO confirm link so you can manually place on demo
    // even when auto-execute is blocked by guardrails (grade floor, etc.).
    // Guarded: this used to be unguarded and, on any @netlify/blobs hiccup,
    // would throw straight past every individual storePending try/catch
    // below and into the outer catch — which sends a bare text error email
    // and returns no reportHtml at all, so the board/committee report never
    // reaches the panel even though "an email" did go out. Now a store
    // failure just means confirm-link buttons are missing; the report
    // itself still builds and displays.
    let store = null;
    try {
      store = getStore("kih-trades");
    } catch (e) {
      console.log(`[scan-validate-live] Blob store unavailable, confirm links will be skipped: ${e.message}`);
    }

    const pendingSetup = {
      grade: top.grade,
      scanGrade: top.scanGrade || top.grade,
      symbol: top.symbol,
      cls: top.cls,
      direction: top.direction,
      entry: top.entry,
      stopLoss: top.stop,
      takeProfit: top.tp1,
      tp1: top.tp1,
      tp2: top.tp2,
      riskPct: 1,
      ...(opts.overrideLot ? { size: opts.overrideLot } : {}),
      rr1: top.rr1,
      sizing: top.sizing || null,
      gradeResolution: gradeResolution || null
    };

    // Store DEMO confirm link (always — fallback when auto-execute is blocked)
    const demoConfirms = [];
    try {
      const dc = await storePending(store, pendingSetup, demoAccountKey, baseUrl);
      demoConfirms.push(dc);
    } catch (e) {
      console.log(`[scan-validate-live] Could not store demo pending: ${e.message}`);
    }

    // Store LIVE confirm links
    const liveAccounts = (ENV.SCAN_VALIDATE_ACCOUNTS || "GATESFX_LIVE,GATESFX_LIVE_2").split(",").map(s => s.trim()).filter(s => s.includes("LIVE"));
    const liveConfirms = [];
    for (const acctKey of liveAccounts) {
      try {
        const c = await storePending(store, pendingSetup, acctKey, baseUrl);
        liveConfirms.push(c);
      } catch (e) {
        console.log(`[scan-validate-live] Could not store pending for ${acctKey}: ${e.message}`);
      }
    }

    const liveSetup = pendingSetup; // alias for downstream use

    // ---- 5. Build and send ONE email — board + committee + demo result + LIVE buttons ----
    const gradeForEmail = {
      scanGrade: top.scanGrade || top.grade,
      filterGrade: filterGradeResult?.filterGrade || "—",
      effectiveGrade: top.grade,
      source: gradeResolution?.source || "scan-only"
    };
    const committeeBlock = fmtCommitteeBlock(verdict, gradeForEmail, top);
    const demoResultBlock = fmtDemoAutoBlock(execResult, demoSetup);
    // If auto-execute failed/was blocked, show a manual DEMO confirm button alongside live links
    const autoDemoOk = execResult?.results?.[0]?.placements?.[0]?.status === "placed"
      || (execResult?.ok === true && !!execResult?.orderId); // flat execute.mjs success shape
    // Always include the demo button so you can re-place or verify on demo manually,
    // even when auto-execute already placed it.
    const allConfirms = [...demoConfirms, ...liveConfirms];
    const liveButtonBlock = allConfirms.length ? fmtLiveConfirmButtons(allConfirms, top, verdict?.accepted ?? true) : "";

    // Inject committee + demo + live-link blocks before the footer.
    // Matches the <!-- Footer --> sentinel that fmtEmail always emits.
    const injectedBlocks = committeeBlock + demoResultBlock + liveButtonBlock;
    const fullHtml = boardHtml.includes("<!-- Footer -->")
      ? boardHtml.replace("<!-- Footer -->", injectedBlocks + "<!-- Footer -->")
      : boardHtml + injectedBlocks; // last-resort: append after board

    const accepted = verdict?.accepted ?? true;
    const subjectFlag = accepted ? "✅" : "⚠️";
    const subject = `${subjectFlag} ${sessionLabel} — ${top.grade} ${top.direction} ${top.symbol} · demo auto + ${liveConfirms.length} live link${liveConfirms.length === 1 ? "" : "s"}`;

    const emailSent = await sendEmail(fullHtml, subject);
    if (!emailSent) console.log(`[scan-validate-live] Email send FAILED for ${sessionLabel} scan (check RESEND_API_KEY / ALERT_EMAIL_TO / provider status) — trade actions above still completed.`);

    return {
      ok: true,
      emailSent,
      count: setups.length,
      validated: true,
      topSetup: top.symbol,
      effectiveGrade: top.grade,
      filterVerdict: verdict?.summary,
      demoExecution: execResult ?? (demoSetup._marketClosed
        ? { ok: false, skipped: true, reason: "market-closed", detail: demoSetup._marketClosedReason }
        : null),
      liveConfirms: liveConfirms.map(c => ({ accountKey: c.accountKey, key: c.key })),
      macro,
      setups,
      reportHtml: fullHtml
    };

  } catch (e) {
    console.log("[scan-validate-live] Error:", e.message);
    // If the scan board was already built before whatever failed (committee
    // block, demo execution, confirm-link storage, etc.), send and return
    // THAT instead of a bare text error — the graded setups are still real
    // and worth seeing even if downstream steps (auto-demo/live links)
    // couldn't complete. Only fall back to the plain text error email when
    // we never even got as far as building a board.
    const errNote = `<div style="border:1px solid #f87171;border-left:4px solid #f87171;border-radius:8px;padding:14px;margin:10px 0;background:#0f0f1a;font-family:Arial">
      <div style="font-size:13px;font-weight:700;color:#f87171;margin-bottom:6px">⚠️ Scan partially failed</div>
      <div style="font-size:12px;color:#b0bdcc">${e.message}</div>
    </div>`;
    const fallbackHtml = boardHtml
      ? (boardHtml.includes("<!-- Footer -->") ? boardHtml.replace("<!-- Footer -->", errNote + "<!-- Footer -->") : boardHtml + errNote)
      : `<p style="font-family:Arial">Scan validation error: ${e.message}</p>`;
    await sendEmail(fallbackHtml, boardHtml ? `⚠️ ${sessionLabel} Scan — partial (see report)` : `⚠️ ${sessionLabel} Scan — error`);
    return { ok: false, error: e.message, macro, setups, reportHtml: fallbackHtml };
  }
}

// Format the LIVE-only confirm buttons (appears BELOW the demo auto block).
// Just the LIVE accounts (GATESFX_LIVE, GATESFX_LIVE_2), styled with the warning red.
function fmtLiveConfirmButtons(confirms, setup, accepted) {
  const gc = { "A+": "#10b981", "A": "#34d399", "B+": "#fbbf24", "B": "#f87171", "C": "#94a3b8", "F": "#6b7280" };
  const gradeColor = gc[setup.grade] || "#fbbf24";

  const note = accepted
    ? `<p style="font-size:12px;color:#b0bdcc;margin:0 0 12px">Committee approved. Tap a LIVE account to place real money. Each confirm re-checks live conditions before sending the order.</p>`
    : `<p style="font-size:12px;color:#f87171;margin:0 0 12px">⚠️ Committee flagged this setup. Links are still active so you can override — but review the filter results above first.</p>`;

  const buttons = confirms.map(c => {
    const isDemo = c.accountKey.includes("DEMO");
    const bg = isDemo ? "#1e3a2f" : "#7f1d1d";
    const border = isDemo ? "#34d399" : "#f87171";
    const label = accountLabel(c.accountKey);
    return `<a href="${c.url}" style="display:inline-block;margin:6px;padding:12px 24px;background:${bg};border:2px solid ${border};border-radius:8px;color:#fff;text-decoration:none;font-weight:700;font-size:14px;font-family:Arial">${label}</a>`;
  }).join("");

  const hasDemo = confirms.some(c => c.accountKey.includes("DEMO"));
  const hasLive = confirms.some(c => c.accountKey.includes("LIVE") && !c.accountKey.includes("DEMO"));
  const headerIcon = hasLive ? "🔴" : "🟢";
  const headerText = hasLive ? "PLACE ON LIVE" : "PLACE ON DEMO";

  return `
  <div style="border:1px solid #2a2a42;border-left:4px solid ${hasLive ? "#f87171" : "#34d399"};border-radius:8px;padding:14px;margin:10px 0;background:#0f0f1a">
    <div style="font-size:13px;font-weight:700;color:#fff;margin-bottom:6px">
      ${headerIcon} ${headerText} — <span style="color:${gradeColor}">${setup.grade}</span> ${setup.direction} ${setup.symbol} @ ${setup.entry}
    </div>
    <div style="font-size:12px;color:#b0bdcc;margin-bottom:10px">Stop ${setup.stop} · TP1 ${setup.tp1} · R:R ${setup.rr1}:1</div>
    ${note}
    <div>${buttons}</div>
    <div style="margin-top:10px;font-size:11px;color:#566070">Each link shows a confirmation screen before placing · Can be tapped again to place another order</div>
  </div>`;
}
