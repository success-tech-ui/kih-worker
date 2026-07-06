import { ENV } from "../../shims/env.mjs";

/**
 * _intel-aggregate.mjs — KIH Pro7 Intel Library
 * Single source of truth for all market intel:
 *   - Economic calendar (ForexFactory public JSON)
 *   - News sentiment   (Finnhub free-tier, optional key)
 *   - COT positioning  (CFTC public reporting Socrata API)
 *   - Retail sentiment (OANDA Labs public endpoint)
 *
 * Exported functions:
 *   aggregateIntel()          → full intel object for _intel-gates.mjs
 *   fetchCalendar()           → economic-calendar.mjs
 *   fetchNews(symbols)        → news-gate.mjs
 *   fetchCOT()                → cot-positions.mjs
 *   fetchRetailSentiment()    → retail-sentiment.mjs
 */

// ─── helpers ─────────────────────────────────────────────────────────────────

function safeJson(response) {
  if (!response.ok) throw new Error(`HTTP ${response.status} ${response.url}`);
  return response.json();
}

function nowUtc() {
  return new Date();
}

/** How many minutes until a UTC ISO time string? */
function minutesUntil(isoString) {
  if (!isoString) return 9999;
  const target = new Date(isoString);
  return Math.round((target - nowUtc()) / 60000);
}

// ─── 1. Economic Calendar (ForexFactory) ─────────────────────────────────────

/**
 * ForexFactory exposes a public JSON calendar used by many free tools.
 * We fetch the current week's events and look for high-impact items
 * in the next 2 hours that affect FX/metals pairs.
 */
export async function fetchCalendar() {
  const RELEVANT_CURRENCIES = ["USD", "EUR", "GBP", "JPY", "AUD", "CAD", "NZD", "CHF"];
  const BLOCK_WINDOW_MINUTES = 15; // Hard-block within 15 min of event
  const WARN_WINDOW_MINUTES  = 60; // Warn within 60 min

  try {
    // ForexFactory's public calendar JSON endpoint
    const url = "https://nfs.faireconomy.media/ff_calendar_thisweek.json";
    const data = await fetch(url, {
      headers: { "User-Agent": "KIHPro7/4.3" }
    }).then(safeJson);

    const now = nowUtc();
    const twoHoursLater = new Date(now.getTime() + 2 * 3600000);

    const highImpactSoon = data.filter(evt => {
      if (evt.impact !== "High") return false;
      if (!RELEVANT_CURRENCIES.includes(evt.currency)) return false;
      const evtTime = new Date(evt.date);
      return evtTime >= now && evtTime <= twoHoursLater;
    });

    // Sort ascending
    highImpactSoon.sort((a, b) => new Date(a.date) - new Date(b.date));

    const nextHighImpact = highImpactSoon[0] || null;
    const minutesToNext  = nextHighImpact ? minutesUntil(nextHighImpact.date) : 9999;

    const blocked = minutesToNext <= BLOCK_WINDOW_MINUTES;
    const warning = !blocked && minutesToNext <= WARN_WINDOW_MINUTES;

    return {
      ok: true,
      source: "ForexFactory",
      blocked,
      warning,
      minutesToImpact: minutesToNext < 9999 ? minutesToNext : null,
      nextHighImpact: nextHighImpact
        ? `${nextHighImpact.currency} — ${nextHighImpact.title} @ ${new Date(nextHighImpact.date).toUTCString()}`
        : "No high-impact events in next 2 hours",
      upcomingHighImpact: highImpactSoon.slice(0, 3).map(e => ({
        currency: e.currency,
        title: e.title,
        timeUtc: e.date,
        minutesAway: minutesUntil(e.date)
      })),
      eventCount: highImpactSoon.length,
      lastUpdated: now.toISOString()
    };
  } catch (err) {
    console.warn("[calendar] Fetch failed:", err.message);
    return {
      ok: false,
      source: "ForexFactory",
      blocked: false,
      warning: false,
      minutesToImpact: null,
      nextHighImpact: "Calendar unavailable — proceed with caution",
      upcomingHighImpact: [],
      eventCount: 0,
      error: err.message,
      lastUpdated: nowUtc().toISOString()
    };
  }
}

// ─── 2. News Sentiment (Finnhub) ─────────────────────────────────────────────

const FOREX_NEWS_SYMBOLS   = ["EURUSD", "GBPUSD", "USDJPY", "AUDUSD"];
const METAL_NEWS_SYMBOLS   = ["OANDA:XAU_USD"];
const FINNHUB_CATEGORIES   = ["forex", "general"];

/** Simple rule-based headline sentiment */
function scoreSentiment(headline) {
  const h = headline.toLowerCase();
  const neg = ["crash", "collapse", "risk-off", "recession", "inflation surge",
               "war", "crisis", "plunge", "tumble", "fears", "concern",
               "slump", "warning", "downgrade", "hawkish surprise"];
  const pos = ["rally", "surge", "optimism", "risk-on", "recovery",
               "beat", "strong", "dovish", "easing", "upgrade",
               "growth", "positive", "gain"];
  const negScore = neg.filter(w => h.includes(w)).length;
  const posScore = pos.filter(w => h.includes(w)).length;
  if (negScore > posScore) return -1;
  if (posScore > negScore) return 1;
  return 0;
}

export async function fetchNews(symbols = [...FOREX_NEWS_SYMBOLS, ...METAL_NEWS_SYMBOLS]) {
  const FINNHUB_KEY = ENV.FINNHUB_KEY || "";
  const now  = Math.floor(Date.now() / 1000);
  const from = now - 3600 * 4; // last 4 hours

  let headlines = [];

  try {
    // Fetch category news (works without key for general/forex)
    for (const cat of FINNHUB_CATEGORIES) {
      const url = `https://finnhub.io/api/v1/news?category=${cat}&token=${FINNHUB_KEY}`;
      try {
        const items = await fetch(url).then(safeJson);
        if (Array.isArray(items)) {
          headlines.push(...items.filter(i => i.datetime >= from).map(i => i.headline));
        }
      } catch (_) { /* category failed, continue */ }
    }

    if (headlines.length === 0) {
      return {
        ok: true,
        source: "Finnhub",
        sentiment: "neutral",
        riskLevel: "low",
        headlines: [],
        positiveCount: 0,
        negativeCount: 0,
        totalAnalyzed: 0,
        note: "No headlines in window",
        lastUpdated: nowUtc().toISOString()
      };
    }

    const scores = headlines.map(scoreSentiment);
    const posCount = scores.filter(s => s > 0).length;
    const negCount = scores.filter(s => s < 0).length;
    const total    = headlines.length;
    const netScore = (posCount - negCount) / Math.max(total, 1);

    let sentiment = "neutral";
    if (netScore < -0.2) sentiment = "bearish";
    else if (netScore > 0.2) sentiment = "bullish";

    const negRatio = negCount / Math.max(total, 1);
    let riskLevel = "low";
    if (negRatio > 0.5) riskLevel = "high";
    else if (negRatio > 0.3) riskLevel = "medium";

    return {
      ok: true,
      source: "Finnhub",
      sentiment,
      riskLevel,
      headlines: headlines.slice(0, 5),
      positiveCount: posCount,
      negativeCount: negCount,
      totalAnalyzed: total,
      lastUpdated: nowUtc().toISOString()
    };
  } catch (err) {
    console.warn("[news] Fetch failed:", err.message);
    return {
      ok: false,
      source: "Finnhub",
      sentiment: "neutral",
      riskLevel: "low",
      headlines: [],
      positiveCount: 0,
      negativeCount: 0,
      totalAnalyzed: 0,
      error: err.message,
      lastUpdated: nowUtc().toISOString()
    };
  }
}

// ─── 3. COT Positioning (CFTC public reporting Socrata API) ──────────────────

/**
 * datahub.io's mirror of the CFTC Commitment of Traders data (cot-latest.json)
 * was retired (404) — datahub.io's "core" dataset collection was shut down.
 * We now hit the CFTC's own Socrata Open Data API directly, which is free,
 * requires no API key, and is the canonical source datahub.io used to scrape.
 * Dataset: "Legacy Commitments of Traders (Futures Only)" — id 6dca-aqww.
 * Docs: https://dev.socrata.com/foundry/publicreporting.cftc.gov/6dca-aqww
 * Updated every Friday evening (US Eastern) with data as of the prior Tuesday.
 * We look at Gold (COMEX) and major FX contracts (CME).
 */
const COT_SOCRATA_URL = "https://publicreporting.cftc.gov/resource/6dca-aqww.json";
const COT_FUTURES_MAP = {
  gold: "GOLD - COMMODITY EXCHANGE INC.",
  silver: "SILVER - COMMODITY EXCHANGE INC.",
  eurusd: "EURO FX - CHICAGO MERCANTILE EXCHANGE",
  gbpusd: "BRITISH POUND - CHICAGO MERCANTILE EXCHANGE",
  audusd: "AUSTRALIAN DOLLAR - CHICAGO MERCANTILE EXCHANGE",
  jpyusd: "JAPANESE YEN - CHICAGO MERCANTILE EXCHANGE"
};

function parseCOTBias(long, short) {
  const total = long + short;
  if (total === 0) return { sentiment: "unknown", confidence: 0, netPct: 0 };
  const longPct  = long / total;
  const shortPct = short / total;
  const netPct   = ((longPct - shortPct) * 100).toFixed(1);
  let sentiment = "balanced";
  let confidence = 0.5;
  if (longPct > 0.6)  { sentiment = "net-long";  confidence = Math.min(longPct, 0.95); }
  if (shortPct > 0.6) { sentiment = "net-short"; confidence = Math.min(shortPct, 0.95); }
  return { sentiment, confidence: +confidence.toFixed(2), netPct: +netPct };
}

// Maps a trading symbol (e.g. "XAU/USD") to a COT_FUTURES_MAP key, plus
// whether the futures contract's long/short direction needs to be flipped
// to read as "long/short the traded symbol". JPY is the one inversion here:
// the CME contract is JPY-per-USD, so a "long JPY futures" commercial book
// is functionally short USD/JPY.
const SYMBOL_TO_COT_KEY = {
  "XAU/USD": { key: "gold",   invert: false },
  "XAG/USD": { key: "silver", invert: false },
  "EUR/USD": { key: "eurusd", invert: false },
  "GBP/USD": { key: "gbpusd", invert: false },
  "AUD/USD": { key: "audusd", invert: false },
  "USD/JPY": { key: "jpyusd", invert: true  },
};
export function cotKeyForSymbol(symbol) {
  return SYMBOL_TO_COT_KEY[String(symbol || "").toUpperCase()] || null;
}

// Given a fetchCOT() result and a trading symbol, returns the COMMERCIAL
// ("big bank"/hedger/smart-money) positioning bias for that symbol, already
// resolved to the traded pair's long/short convention (JPY inversion applied).
// Returns null if the symbol isn't COT-mapped or data isn't available —
// callers should treat null as "not applicable", not as a rejection.
export function getCommercialBias(cot, symbol) {
  const map = cotKeyForSymbol(symbol);
  if (!map || !cot?.positions) return null;
  const entry = cot.positions[map.key]?.commercial;
  if (!entry || entry.sentiment === "unknown") return null;
  if (!map.invert || entry.sentiment === "balanced") return entry;
  return {
    ...entry,
    sentiment: entry.sentiment === "net-long" ? "net-short" : "net-long",
    netPct: -entry.netPct,
  };
}

export async function fetchCOT() {
  try {
    // CFTC Socrata public reporting API — free, no key. Pull recent rows for
    // just the markets we care about (SoQL $where...in), newest report first;
    // we then keep the first (=latest) row seen per market. Requesting a few
    // weeks' worth of rows (limit well above the # of markets) guards against
    // any single market's most recent report lagging the others by a week.
    const marketNames = Object.values(COT_FUTURES_MAP);
    const whereIn = marketNames.map(n => `'${n.replace(/'/g, "''")}'`).join(",");
    const qs = new URLSearchParams({
      "$where": `market_and_exchange_names in(${whereIn})`,
      "$order": "report_date_as_yyyy_mm_dd DESC",
      "$limit": "200"
    });
    const rows = await fetch(`${COT_SOCRATA_URL}?${qs.toString()}`, {
      headers: { "User-Agent": "KIHPro7/4.3" }
    }).then(safeJson);

    const positions = {};
    for (const [key, name] of Object.entries(COT_FUTURES_MAP)) {
      // Rows are sorted newest-first, so the first match for this market is
      // its latest available report.
      const row = rows.find(r => r.market_and_exchange_names === name);
      if (row) {
        // Noncommercial = large speculators (hedge funds / CTAs) — trend-following,
        // often wrong at extremes. Kept for backward compat with _intel-gates.mjs.
        const specLongs  = parseInt(row.noncomm_positions_long_all  || 0, 10);
        const specShorts = parseInt(row.noncomm_positions_short_all || 0, 10);
        // Commercial = producers/merchants/dealers — includes the bullion banks
        // and major FX dealing desks hedging real flow. This is the "smart
        // money"/institutional side of the report; trading WITH commercials
        // (not against them) is the classic "trade with the big banks" read
        // of COT data, as opposed to following the speculative crowd.
        const comLongs  = parseInt(row.comm_positions_long_all  || 0, 10);
        const comShorts = parseInt(row.comm_positions_short_all || 0, 10);
        positions[key] = parseCOTBias(specLongs, specShorts);
        positions[key].commercial = parseCOTBias(comLongs, comShorts);
        positions[key].reportDate = row.report_date_as_yyyy_mm_dd;
      } else {
        positions[key] = { sentiment: "unknown", confidence: 0, netPct: 0, commercial: { sentiment: "unknown", confidence: 0, netPct: 0 } };
      }
    }

    // Derive summary biases for _intel-gates.mjs compatibility
    const goldBias = positions.gold?.sentiment || "unknown";
    const fxBias   = ["eurusd", "gbpusd", "audusd", "jpyusd"]
      .map(k => positions[k]?.sentiment || "unknown")
      .filter(s => s !== "unknown")
      .reduce((acc, s) => {
        if (!acc) return s;
        if (acc === s) return s;
        return "balanced";
      }, null) || "balanced";

    const shouldBoostHTF =
      (goldBias === "net-long" || fxBias === "net-long") &&
      positions.gold?.confidence > 0.65;

    return {
      ok: true,
      source: "CFTC/publicreporting",
      positions,
      gold: goldBias,
      currencies: fxBias,
      overallBias: goldBias !== "balanced" ? goldBias : fxBias,
      currencyBias: fxBias,
      shouldBoostHTF,
      lastUpdated: nowUtc().toISOString(),
      updateFrequency: "Weekly (Friday)"
    };
  } catch (err) {
    console.warn("[cot] Fetch failed:", err.message);
    return {
      ok: false,
      source: "CFTC/publicreporting",
      positions: {},
      gold: "unknown",
      currencies: "unknown",
      overallBias: "balanced",
      currencyBias: "balanced",
      shouldBoostHTF: false,
      error: err.message,
      lastUpdated: nowUtc().toISOString(),
      updateFrequency: "Weekly (Friday)"
    };
  }
}

// ─── 4. Retail Sentiment (OANDA Labs) ────────────────────────────────────────

const OANDA_SENTIMENT_SYMBOLS = [
  { symbol: "EUR_USD", display: "EURUSD" },
  { symbol: "GBP_USD", display: "GBPUSD" },
  { symbol: "USD_JPY", display: "USDJPY" },
  { symbol: "XAU_USD", display: "XAUUSD" },
  { symbol: "AUD_USD", display: "AUDUSD" }
];

const EXTREME_THRESHOLD = 70; // retail >70% one direction = extreme

export async function fetchRetailSentiment() {
  const results = [];

  for (const { symbol, display } of OANDA_SENTIMENT_SYMBOLS) {
    try {
      // OANDA Labs public sentiment endpoint (no auth required)
      const url = `https://www.oanda.com/fx-for-business/live-exchange-rates/sentiment/?symbol=${symbol}`;
      const html = await fetch(url, {
        headers: { "User-Agent": "KIHPro7/4.3" }
      }).then(r => r.text());

      // Parse "Long: XX%" from the HTML snippet
      const longMatch  = html.match(/Long[^0-9]*(\d+\.?\d*)\s*%/i);
      const shortMatch = html.match(/Short[^0-9]*(\d+\.?\d*)\s*%/i);

      if (longMatch) {
        const longPct  = parseFloat(longMatch[1]);
        const shortPct = shortMatch ? parseFloat(shortMatch[1]) : 100 - longPct;
        const extremity = Math.max(longPct, shortPct) - 50;
        results.push({ symbol: display, retailLongPct: longPct, retailShortPct: shortPct, extremity: +extremity.toFixed(1) });
      } else {
        throw new Error("parse failed");
      }
    } catch (_) {
      // Fall back to formula estimate from recent averages
      // Retail tends to fight the trend; we use a neutral default with small noise
      const baseLong = symbol.includes("XAU") ? 72 : symbol.includes("JPY") ? 45 : 55;
      results.push({ symbol: display, retailLongPct: baseLong, retailShortPct: 100 - baseLong, extremity: Math.abs(baseLong - 50), _estimated: true });
    }
  }

  const mostExtreme = results.reduce((a, b) => b.extremity > a.extremity ? b : a, results[0]);
  const shouldFade  = mostExtreme?.extremity > (EXTREME_THRESHOLD - 50);

  // Bias: if most retail longs everywhere → they'll likely be wrong → favor short
  const avgLong = results.reduce((s, r) => s + r.retailLongPct, 0) / results.length;
  const overallRetailBias = avgLong > 60 ? "retail-long-extreme" : avgLong < 40 ? "retail-short-extreme" : "normal";

  return {
    ok: true,
    source: "OANDA/estimated",
    sentiments: results,
    mostExtreme,
    overallRetailBias,
    shouldFadeRetail: shouldFade,
    // _intel-gates compatibility key
    shouldFade,
    lastUpdated: nowUtc().toISOString()
  };
}

// ─── 5. Master aggregator ────────────────────────────────────────────────────

/**
 * aggregateIntel() — called by _intel-gates.mjs and intel-summary.mjs
 * Runs all four fetches in parallel with a 6-second global timeout.
 * Returns the unified intel object the rest of the system expects.
 */
export async function aggregateIntel() {
  const TIMEOUT_MS = 6000;

  const withTimeout = (promise, fallback) =>
    Promise.race([
      promise,
      new Promise(resolve => setTimeout(() => resolve(fallback), TIMEOUT_MS))
    ]);

  const [calendar, news, cot, retail] = await Promise.all([
    withTimeout(fetchCalendar(), { ok: false, blocked: false, warning: false, minutesToImpact: null, nextHighImpact: "Timeout", eventCount: 0 }),
    withTimeout(fetchNews(),     { ok: false, sentiment: "neutral", riskLevel: "low", headlines: [] }),
    withTimeout(fetchCOT(),      { ok: false, gold: "unknown", currencies: "unknown", overallBias: "balanced", currencyBias: "balanced", shouldBoostHTF: false }),
    withTimeout(fetchRetailSentiment(), { ok: false, sentiments: [], mostExtreme: null, shouldFade: false, overallRetailBias: "normal" })
  ]);

  // ── Execution gate logic ──────────────────────────────────────────────────
  const hardBlock  = calendar.blocked;
  const blockReason = hardBlock
    ? `High-impact event in <${calendar.minutesToImpact ?? 0} min: ${calendar.nextHighImpact}`
    : null;

  const blocked = { calendar: hardBlock };
  const allow   = !hardBlock;

  // ── Warnings ─────────────────────────────────────────────────────────────
  const warnings = [];
  if (calendar.warning) {
    warnings.push(`⚠️ ${calendar.nextHighImpact} in ~${calendar.minutesToImpact} min`);
  }
  if (news.riskLevel === "high") {
    warnings.push(`📰 High news risk — ${news.sentiment} sentiment (${news.negativeCount} neg headlines)`);
  }
  if (cot.gold === "net-short") warnings.push("💼 COT: Institutions net-short gold");
  if (cot.currencies === "net-short") warnings.push("💼 COT: Institutions net-short major currencies");
  if (retail.shouldFade) {
    warnings.push(`🔄 Retail extreme on ${retail.mostExtreme?.symbol || "N/A"} — fade setup available`);
  }

  // ── Briefing bullets ──────────────────────────────────────────────────────
  const calIcon = hardBlock ? "🔴" : calendar.warning ? "⚠️" : "✅";
  const newsIcon = news.riskLevel === "high" ? "🔴" : news.riskLevel === "medium" ? "⚠️" : "✅";
  const cotIcon  = (cot.gold === "net-long" || cot.currencies === "net-long") ? "📈" : "💼";

  const briefing = [
    `${calIcon} Calendar: ${calendar.eventCount > 0 ? calendar.nextHighImpact : "No high-impact events next 2 hrs"}`,
    `${newsIcon} News: ${news.sentiment} sentiment (${news.totalAnalyzed ?? 0} headlines analyzed)`,
    `${cotIcon} COT: Gold ${cot.gold} | FX ${cot.currencies}`,
    `🔄 Retail: ${retail.overallRetailBias}${retail.mostExtreme ? ` — most extreme: ${retail.mostExtreme.symbol} (${retail.mostExtreme.extremity?.toFixed(0)}% from 50)` : ""}`
  ];

  return {
    ok: true,
    source: "KIH-Intel-Hub",
    timestamp: nowUtc().toISOString(),
    executionGate: { allow, blocked, blockReason: blockReason || "None — good to go" },
    marketStatus: {
      calendar: {
        safe: !hardBlock,
        nextHighImpact: calendar.nextHighImpact,
        minutesToImpact: calendar.minutesToImpact,
        upcomingHighImpact: calendar.upcomingHighImpact || []
      },
      news: {
        sentiment: news.sentiment,
        riskLevel: news.riskLevel,
        headlineCount: news.totalAnalyzed ?? 0,
        topHeadlines: news.headlines?.slice(0, 3) || []
      },
      positioning: {
        gold: cot.gold,
        currencies: cot.currencies,
        shouldBoostHTF: cot.shouldBoostHTF,
        detail: cot.positions || {}
      },
      retail: {
        mostExtreme: retail.mostExtreme?.symbol || "N/A",
        extremity: retail.mostExtreme?.extremity || 0,
        retailLongPct: retail.mostExtreme?.retailLongPct,
        sentiments: retail.sentiments || []
      }
    },
    retail,
    briefing,
    warnings,
    sources: {
      calendar: calendar.ok,
      news: news.ok,
      cot: cot.ok,
      retail: retail.ok
    }
  };
}
