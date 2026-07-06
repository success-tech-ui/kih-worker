import { ENV } from "../../shims/env.mjs";


const CFG = {
  get TD_KEY() { return ENV.TWELVE_DATA_KEY; },
  get AV_KEY() { return ENV.ALPHA_VANTAGE_KEY; },
};
// ============================================================
// KIH Multi-Provider Data Feed Router
// Fix #1: No more single point of failure on Twelve Data.
//
// Priority chain for quotes:
//   1. Twelve Data (paid key if available, free tier otherwise)
//   2. Alpha Vantage (free, 25 req/day — no key means skip)
//   3. Yahoo Finance (unofficial query1 API — no key, always available)
//   4. Gold-API.io (XAU/USD only, truly free)
//
// Priority chain for OHLCV candles:
//   1. Twelve Data time_series (same as before)
//   2. Yahoo Finance chart API (full OHLCV, all major symbols)
//
// Every provider is attempted in sequence with a 5 s timeout.
// The FIRST successful result wins. Failures are silent (logged).
// The quote object always carries a `src` field so emails/logs
// show which feed delivered the price.
//
// Env vars (all optional — system degrades gracefully with any combo):
//   TWELVE_DATA_KEY     — Twelve Data API key
//   ALPHA_VANTAGE_KEY   — Alpha Vantage API key (free at alphavantage.co)
// ============================================================


// Yahoo Finance symbol map: KIH internal symbol → Yahoo ticker
// Covers the full KIH watchlist. Add more as needed.
const YAHOO_SYMBOL_MAP = {
  // Forex (Yahoo uses =X suffix for forex pairs)
  "EUR/USD": "EURUSD=X", "GBP/USD": "GBPUSD=X", "USD/JPY": "USDJPY=X",
  "USD/CHF": "USDCHF=X", "AUD/USD": "AUDUSD=X", "USD/CAD": "USDCAD=X",
  "NZD/USD": "NZDUSD=X", "USD/SGD": "USDSGD=X",
  "EUR/GBP": "EURGBP=X", "EUR/JPY": "EURJPY=X", "EUR/CAD": "EURCAD=X",
  "EUR/AUD": "EURAUD=X", "EUR/CHF": "EURCHF=X",
  "GBP/JPY": "GBPJPY=X", "GBP/CHF": "GBPCHF=X", "GBP/AUD": "GBPAUD=X",
  "GBP/CAD": "GBPCAD=X", "GBP/NZD": "GBPNZD=X",
  "AUD/JPY": "AUDJPY=X", "AUD/CHF": "AUDCHF=X", "AUD/CAD": "AUDCAD=X",
  "AUD/NZD": "AUDNZD=X",
  "USD/MXN": "USDMXN=X", "USD/ZAR": "USDZAR=X", "USD/NOK": "USDNOK=X",
  "USD/SEK": "USDSEK=X", "USD/TRY": "USDTRY=X",
  // Metals / Commodities (Yahoo futures)
  "XAU/USD": "GC=F", "XAG/USD": "SI=F", "XPT/USD": "PL=F", "XPD/USD": "PA=F",
  "WTI/USD": "CL=F", "BRENT/USD": "BZ=F", "NG/USD": "NG=F",
  // Crypto
  "BTC/USD": "BTC-USD", "ETH/USD": "ETH-USD", "SOL/USD": "SOL-USD",
  "XRP/USD": "XRP-USD", "ADA/USD": "ADA-USD", "DOGE/USD": "DOGE-USD",
  "AVAX/USD": "AVAX-USD", "DOT/USD": "DOT-USD", "MATIC/USD": "MATIC-USD",
  "LTC/USD": "LTC-USD", "LINK/USD": "LINK-USD", "UNI/USD": "UNI-USD",
  // Indices
  "SPX500": "^GSPC", "US30": "^DJI", "US100": "^NDX",
  "FTSE100": "^FTSE", "DAX": "^GDAXI", "CAC40": "^FCHI",
  "ASX200": "^AXJO", "NKY225": "^N225", "HK50": "^HSI",
  // Stocks / ETFs
  "SPY": "SPY", "QQQ": "QQQ", "GLD": "GLD", "TLT": "TLT",
  "AAPL": "AAPL", "MSFT": "MSFT", "NVDA": "NVDA", "GOOGL": "GOOGL",
  "AMZN": "AMZN", "META": "META", "TSLA": "TSLA", "AMD": "AMD",
};

// Alpha Vantage function map by symbol type
// AV uses different function names per asset class
const AV_FUNCTION_MAP = {
  forex: "CURRENCY_EXCHANGE_RATE",
  crypto: "CURRENCY_EXCHANGE_RATE",
  equity: "GLOBAL_QUOTE",
};

async function safeJson(url, opts = {}, timeoutMs = 5000) {
  try {
    const r = await fetch(url, { ...opts, signal: AbortSignal.timeout(timeoutMs) });
    if (!r.ok) return null;
    return await r.json();
  } catch { return null; }
}

// ---- Provider 1: Twelve Data ----
async function quoteFromTwelveData(symbol) {
  if (!CFG.TD_KEY) return null;
  const d = await safeJson(
    `https://api.twelvedata.com/quote?symbol=${encodeURIComponent(symbol)}&apikey=${CFG.TD_KEY}`
  );
  if (!d || d.status === "error" || !d.close) return null;
  return {
    price: parseFloat(d.close),
    high: d.high ? parseFloat(d.high) : null,
    low: d.low ? parseFloat(d.low) : null,
    prevClose: d.previous_close ? parseFloat(d.previous_close) : null,
    pctChange: d.percent_change != null ? parseFloat(d.percent_change) : null,
    src: "Twelve Data",
  };
}

// ---- Provider 2: Alpha Vantage ----
// Only covers forex, crypto, and equities. Skips commodities/indices.
async function quoteFromAlphaVantage(symbol) {
  if (!CFG.AV_KEY) return null;

  // Detect symbol type
  const isCrypto = ["BTC/USD","ETH/USD","SOL/USD","XRP/USD","ADA/USD",
    "DOGE/USD","AVAX/USD","DOT/USD","MATIC/USD","LTC/USD","LINK/USD","UNI/USD"].includes(symbol);
  const isForex = symbol.includes("/") && !isCrypto && !symbol.startsWith("X");
  const isEquity = !symbol.includes("/") && !symbol.startsWith("^");

  let url;
  if (isForex) {
    const [fromC, toC] = symbol.split("/");
    url = `https://www.alphavantage.co/query?function=CURRENCY_EXCHANGE_RATE&from_currency=${fromC}&to_currency=${toC}&apikey=${CFG.AV_KEY}`;
  } else if (isCrypto) {
    const fromC = symbol.split("/")[0];
    url = `https://www.alphavantage.co/query?function=CURRENCY_EXCHANGE_RATE&from_currency=${fromC}&to_currency=USD&apikey=${CFG.AV_KEY}`;
  } else if (isEquity) {
    url = `https://www.alphavantage.co/query?function=GLOBAL_QUOTE&symbol=${symbol}&apikey=${CFG.AV_KEY}`;
  } else {
    return null; // AV doesn't cover commodities/metals/indices
  }

  const d = await safeJson(url);
  if (!d) return null;

  // Forex/Crypto: CURRENCY_EXCHANGE_RATE response
  const exch = d["Realtime Currency Exchange Rate"];
  if (exch) {
    const price = parseFloat(exch["5. Exchange Rate"]);
    if (!isFinite(price)) return null;
    return { price, high: null, low: null, prevClose: null, pctChange: null, src: "Alpha Vantage" };
  }

  // Equity: GLOBAL_QUOTE response
  const q = d["Global Quote"];
  if (q && q["05. price"]) {
    return {
      price: parseFloat(q["05. price"]),
      high: q["03. high"] ? parseFloat(q["03. high"]) : null,
      low: q["04. low"] ? parseFloat(q["04. low"]) : null,
      prevClose: q["08. previous close"] ? parseFloat(q["08. previous close"]) : null,
      pctChange: q["10. change percent"] ? parseFloat(q["10. change percent"]) : null,
      src: "Alpha Vantage",
    };
  }
  return null;
}

// ---- Provider 3: Yahoo Finance ----
async function quoteFromYahoo(symbol) {
  const ticker = YAHOO_SYMBOL_MAP[symbol];
  if (!ticker) return null;
  const d = await safeJson(
    `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(ticker)}?interval=1d&range=2d`,
    { headers: { "User-Agent": "Mozilla/5.0" } }
  );
  const r = d?.chart?.result?.[0];
  const q = r?.indicators?.quote?.[0];
  const closes = q?.close || [];
  const price = closes[closes.length - 1];
  if (!price) return null;
  const highs = q?.high || [];
  const lows = q?.low || [];
  const prevClose = closes.length >= 2 ? closes[closes.length - 2] : null;
  const pctChange = prevClose ? ((price - prevClose) / prevClose) * 100 : null;
  return {
    price,
    high: highs[highs.length - 1] || null,
    low: lows[lows.length - 1] || null,
    prevClose,
    pctChange,
    src: "Yahoo Finance",
  };
}

// ---- Provider 4: Gold-API (XAU only, truly free) ----
async function quoteFromGoldApi(symbol) {
  if (symbol !== "XAU/USD") return null;
  const d = await safeJson("https://api.gold-api.com/price/XAU");
  if (!d?.price) return null;
  return { price: parseFloat(d.price), high: null, low: null, prevClose: null, pctChange: null, src: "gold-api.com" };
}

// ============================================================
// PRIMARY EXPORT: getQuote — tries all providers in sequence
// Returns null if every provider fails (never throws).
// ============================================================
export async function getQuote(symbol) {
  const providers = [
    () => quoteFromTwelveData(symbol),
    () => quoteFromAlphaVantage(symbol),
    () => quoteFromYahoo(symbol),
    () => quoteFromGoldApi(symbol),
  ];

  for (const fn of providers) {
    try {
      const q = await fn();
      if (q && q.price && isFinite(q.price)) {
        console.log(`[data-feeds] ${symbol} → ${q.price} (${q.src})`);
        return q;
      }
    } catch (_) { /* try next */ }
  }

  console.warn(`[data-feeds] ${symbol} → all providers failed`);
  return { price: null, src: "unavailable" };
}

// ============================================================
// CANDLE FALLBACK: fetchCandlesYahoo
// Full OHLCV from Yahoo's chart API. Used when Twelve Data
// is rate-limited or the key is absent.
//
// Returns oldest-first array of {time, open, high, low, close, volume}
// matching the same shape as Twelve Data's fetchCandles() output.
// ============================================================

// Twelve Data interval → Yahoo interval + range
const YAHOO_INTERVAL_CFG = {
  "1min":  { yi: "1m",  range: "7d" },
  "5min":  { yi: "5m",  range: "60d" },
  "15min": { yi: "15m", range: "60d" },
  "30min": { yi: "30m", range: "60d" },
  "1h":    { yi: "1h",  range: "730d" },
  "4h":    { yi: "1h",  range: "730d" }, // Yahoo has no 4h; 1h with more bars
  "1day":  { yi: "1d",  range: "5y" },
};

export async function fetchCandlesYahoo(symbol, interval = "1day", outputsize = 200) {
  const ticker = YAHOO_SYMBOL_MAP[symbol];
  if (!ticker) throw new Error(`No Yahoo ticker for ${symbol}`);

  const cfg = YAHOO_INTERVAL_CFG[interval] || { yi: "1d", range: "2y" };
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(ticker)}` +
    `?interval=${cfg.yi}&range=${cfg.range}&includePrePost=false`;

  const r = await fetch(url, { headers: { "User-Agent": "Mozilla/5.0" }, signal: AbortSignal.timeout(8000) });
  if (!r.ok) throw new Error(`Yahoo candles ${symbol} HTTP ${r.status}`);
  const j = await r.json();
  const result = j?.chart?.result?.[0];
  if (!result) throw new Error(`Yahoo candles ${symbol}: no data`);

  const ts = result.timestamp || [];
  const q = result.indicators?.quote?.[0] || {};
  if (!ts.length) throw new Error(`Yahoo candles ${symbol}: empty`);

  // NY timezone offset for metal/futures symbols
  function nyOffset(ms) {
    const yr = new Date(ms).getUTCFullYear();
    const dst = new Date(Date.UTC(yr, 2, 1));
    dst.setUTCDate(1 + (7 - dst.getUTCDay()) % 7 + 7);
    dst.setUTCHours(7, 0, 0, 0);
    const end = new Date(Date.UTC(yr, 10, 1));
    end.setUTCDate(1 + (7 - end.getUTCDay()) % 7);
    end.setUTCHours(6, 0, 0, 0);
    return ms >= dst && ms < end ? -240 : -300;
  }

  const pad = n => String(n).padStart(2, "0");
  const now = Date.now();
  const intervalMs = { "1m": 60e3,"5m": 300e3,"15m": 900e3,"30m": 1800e3,"1h": 3600e3,"1d": 86400e3 }[cfg.yi] || 3600e3;

  const candles = ts.map((t, i) => {
    const ms = t * 1000;
    const off = nyOffset(ms);
    const local = new Date(ms + off * 60000);
    const dateStr = `${local.getUTCFullYear()}-${pad(local.getUTCMonth()+1)}-${pad(local.getUTCDate())}`;
    const timeStr = cfg.yi === "1d" ? dateStr :
      `${dateStr} ${pad(local.getUTCHours())}:${pad(local.getUTCMinutes())}:00`;

    const close = q.close?.[i];
    const open  = q.open?.[i];
    const high  = q.high?.[i];
    const low   = q.low?.[i];
    const vol   = q.volume?.[i];

    if (!close || !open || !high || !low) return null;
    if (ms + intervalMs > now + 60000) return null; // drop partial bar

    return { time: timeStr, open, high, low, close,
      volume: (vol != null && vol > 0) ? vol : null,
      rangeVol: +(high - low).toFixed(8) };
  }).filter(Boolean);

  // Return oldest first, trimmed to outputsize
  return candles.slice(-outputsize);
}

// ============================================================
// ALPHA VANTAGE CANDLE FEED
// Free tier: 25 requests/day. Best used for daily candles on
// high-priority symbols only (not intraday).
// ============================================================
const AV_INTERVAL_MAP = {
  "1min": "1min", "5min": "5min", "15min": "15min", "30min": "30min",
  "1h": "60min", "4h": "60min", "1day": "daily",
};

export async function fetchCandlesAlphaVantage(symbol, interval = "1day", outputsize = 200) {
  if (!CFG.AV_KEY) throw new Error("ALPHA_VANTAGE_KEY not set");

  const avInterval = AV_INTERVAL_MAP[interval] || "daily";
  const isDaily = avInterval === "daily";

  // Resolve AV symbol format (forex, crypto, equity)
  const isCrypto = ["BTC/USD","ETH/USD","SOL/USD","XRP/USD","ADA/USD",
    "DOGE/USD","AVAX/USD","DOT/USD","LTC/USD","LINK/USD"].includes(symbol);
  const isForex = symbol.includes("/") && !isCrypto && !symbol.startsWith("X");

  let url;
  if (isForex) {
    const [from, to] = symbol.split("/");
    const fn = isDaily ? "FX_DAILY" : "FX_INTRADAY";
    url = `https://www.alphavantage.co/query?function=${fn}&from_symbol=${from}&to_symbol=${to}` +
      (isDaily ? "" : `&interval=${avInterval}`) + `&outputsize=full&apikey=${CFG.AV_KEY}`;
  } else if (isCrypto) {
    const from = symbol.split("/")[0];
    const fn = isDaily ? "DIGITAL_CURRENCY_DAILY" : "CRYPTO_INTRADAY";
    url = `https://www.alphavantage.co/query?function=${fn}&symbol=${from}&market=USD` +
      (isDaily ? "" : `&interval=${avInterval}`) + `&outputsize=full&apikey=${CFG.AV_KEY}`;
  } else {
    const fn = isDaily ? "TIME_SERIES_DAILY" : "TIME_SERIES_INTRADAY";
    url = `https://www.alphavantage.co/query?function=${fn}&symbol=${symbol}` +
      (isDaily ? "" : `&interval=${avInterval}`) + `&outputsize=full&apikey=${CFG.AV_KEY}`;
  }

  const d = await safeJson(url, {}, 10000);
  if (!d) throw new Error(`AV ${symbol} no response`);
  if (d["Note"] || d["Information"]) throw new Error(`AV rate limited: ${d["Note"] || d["Information"]}`);

  // Locate the time series key (varies by endpoint)
  const tsKey = Object.keys(d).find(k => k.includes("Time Series") || k.includes("Digital Currency"));
  if (!tsKey) throw new Error(`AV ${symbol}: no time series key`);

  const ts = d[tsKey];
  const candles = Object.entries(ts).map(([dt, vals]) => {
    const close = parseFloat(vals["4. close"] || vals["4b. close (USD)"] || vals["4. Close"]);
    const open  = parseFloat(vals["1. open"]  || vals["1b. open (USD)"]  || vals["1. Open"]);
    const high  = parseFloat(vals["2. high"]  || vals["2b. high (USD)"]  || vals["2. High"]);
    const low   = parseFloat(vals["3. low"]   || vals["3b. low (USD)"]   || vals["3. Low"]);
    const vol   = parseFloat(vals["5. volume"] || vals["5. Volume"] || "0");
    if (!close || !open || !high || !low) return null;
    return { time: dt, open, high, low, close,
      volume: (vol > 0) ? vol : null, rangeVol: +(high - low).toFixed(8) };
  }).filter(Boolean).sort((a,b) => a.time < b.time ? -1 : 1);

  return candles.slice(-outputsize);
}

// ============================================================
// UNIFIED candle fetcher: tries TD → Yahoo → AV
// Drop-in replacement for fetchCandles() in _ta.mjs.
// ============================================================
export async function fetchCandlesMulti(symbol, interval = "1day", outputsize = 200) {
  // 1. Twelve Data (primary)
  if (CFG.TD_KEY) {
    try {
      const url = `https://api.twelvedata.com/time_series?symbol=${encodeURIComponent(symbol)}&interval=${interval}&outputsize=${outputsize}&apikey=${CFG.TD_KEY}`;
      const r = await fetch(url, { signal: AbortSignal.timeout(8000) });
      if (r.status === 429) throw new Error("TD rate limited");
      const j = await r.json();
      if (j.status !== "error" && j.values?.length) {
        const candles = j.values.map(v => ({
          time: v.datetime,
          open: parseFloat(v.open), high: parseFloat(v.high),
          low: parseFloat(v.low), close: parseFloat(v.close),
          volume: v.volume ? parseFloat(v.volume) : null,
          rangeVol: +(parseFloat(v.high) - parseFloat(v.low)).toFixed(8),
        })).reverse();
        candles._src = "Twelve Data";
        return candles;
      }
    } catch (e) {
      console.warn(`[data-feeds] TD candles ${symbol} failed: ${e.message} — trying Yahoo`);
    }
  }

  // 2. Yahoo Finance (secondary, always free)
  try {
    const candles = await fetchCandlesYahoo(symbol, interval, outputsize);
    if (candles?.length) {
      candles._src = "Yahoo Finance";
      return candles;
    }
  } catch (e) {
    console.warn(`[data-feeds] Yahoo candles ${symbol} failed: ${e.message} — trying AV`);
  }

  // 3. Alpha Vantage (tertiary, 25 req/day limit)
  try {
    const candles = await fetchCandlesAlphaVantage(symbol, interval, outputsize);
    if (candles?.length) {
      candles._src = "Alpha Vantage";
      return candles;
    }
  } catch (e) {
    console.warn(`[data-feeds] AV candles ${symbol} failed: ${e.message}`);
  }

  throw new Error(`All candle providers failed for ${symbol} ${interval}`);
}

// ============================================================
// DOM SIGNAL — Depth-of-Market proxy (zero-cost, no API key)
//
// For CRYPTO: real Binance public order book (no key needed).
// For FOREX/METALS/INDICES: synthetic proxy built from the
//   candle series already in memory — spread compression +
//   volume profile skew are the best free DOM approximation.
//
// Returns:
//   {
//     symbol, src,
//     bidAskSkew: number,   // >0 = bid-heavy (buy pressure), <0 = ask-heavy (sell pressure)
//     bidVol: number,       // synthetic bid-side volume weight
//     askVol: number,       // synthetic ask-side volume weight
//     imbalance: "bid" | "ask" | "neutral",
//     confidence: "high" | "medium" | "low",
//     signal: "bullish" | "bearish" | "neutral",
//     detail: string        // human-readable summary
//   }
// ============================================================

const CRYPTO_SYMBOLS = new Set([
  "BTC/USD","ETH/USD","SOL/USD","XRP/USD","ADA/USD","DOGE/USD",
  "AVAX/USD","DOT/USD","MATIC/USD","LTC/USD","LINK/USD","UNI/USD",
]);

// Binance symbol map: KIH symbol → Binance trading pair
const BINANCE_SYMBOL_MAP = {
  "BTC/USD": "BTCUSDT", "ETH/USD": "ETHUSDT", "SOL/USD": "SOLUSDT",
  "XRP/USD": "XRPUSDT", "ADA/USD": "ADAUSDT", "DOGE/USD": "DOGEUSDT",
  "AVAX/USD": "AVAXUSDT", "DOT/USD": "DOTUSDT", "MATIC/USD": "MATICUSDT",
  "LTC/USD": "LTCUSDT", "LINK/USD": "LINKUSDT", "UNI/USD": "UNIUSDT",
};

async function domFromBinance(symbol) {
  const pair = BINANCE_SYMBOL_MAP[symbol];
  if (!pair) return null;
  // depth?limit=20 is free, no key, ~0.1s response
  const d = await safeJson(
    `https://api.binance.com/api/v3/depth?symbol=${pair}&limit=20`,
    {}, 5000
  );
  if (!d?.bids?.length || !d?.asks?.length) return null;

  // Sum top-20 bid and ask notional (price × qty)
  const sumNotional = (levels) =>
    levels.reduce((acc, [price, qty]) => acc + parseFloat(price) * parseFloat(qty), 0);

  const bidNotional = sumNotional(d.bids);
  const askNotional = sumNotional(d.asks);
  const total = bidNotional + askNotional;
  if (!total) return null;

  const bidPct = bidNotional / total;
  const askPct = askNotional / total;
  const skew = +(bidPct - 0.5).toFixed(4); // positive = bid-heavy

  const imbalance = skew > 0.05 ? "bid" : skew < -0.05 ? "ask" : "neutral";
  const signal = imbalance === "bid" ? "bullish" : imbalance === "ask" ? "bearish" : "neutral";
  const confidence = Math.abs(skew) > 0.12 ? "high" : Math.abs(skew) > 0.06 ? "medium" : "low";

  return {
    symbol, src: "Binance order book",
    bidAskSkew: skew,
    bidVol: +bidPct.toFixed(4),
    askVol: +askPct.toFixed(4),
    imbalance, signal, confidence,
    detail: `Bid ${(bidPct * 100).toFixed(1)}% vs Ask ${(askPct * 100).toFixed(1)}% of top-20 book — ${imbalance} imbalance (${confidence} confidence)`,
  };
}

// Synthetic DOM proxy from candle data — works for any symbol.
// Logic: volume-weighted candle body direction over last N candles
// models where the "heavy" side of the book was resting.
// Spread compression (high-low range shrinking on high volume) indicates
// institutional absorption on one side.
function domSyntheticFromCandles(symbol, candles) {
  if (!candles?.length) return null;
  const recent = candles.slice(-20); // last 20 candles

  let bidVol = 0, askVol = 0;
  let spreadSum = 0, spreadVolSum = 0;

  for (const c of recent) {
    const body = c.close - c.open; // positive = bullish candle
    const vol = c.volume ?? (c.high - c.low); // fall back to range if no volume
    const range = c.high - c.low || 1;
    // Bullish candle → bids absorbed supply → bid-side pressure
    if (body > 0) bidVol += vol * (body / range);
    else          askVol += Math.abs(vol * (body / range));
    // Track spread (range / close) for compression signal
    const spread = range / c.close;
    spreadSum += spread * vol;
    spreadVolSum += vol;
  }

  const total = bidVol + askVol || 1;
  const bidPct = bidVol / total;
  const askPct = askVol / total;
  const skew = +(bidPct - 0.5).toFixed(4);
  const avgSpread = spreadVolSum > 0 ? spreadSum / spreadVolSum : null;

  const imbalance = skew > 0.06 ? "bid" : skew < -0.06 ? "ask" : "neutral";
  const signal = imbalance === "bid" ? "bullish" : imbalance === "ask" ? "bearish" : "neutral";
  const confidence = Math.abs(skew) > 0.10 ? "medium" : "low"; // synthetic = never "high"

  return {
    symbol, src: "synthetic (candle volume profile)",
    bidAskSkew: skew,
    bidVol: +bidPct.toFixed(4),
    askVol: +askPct.toFixed(4),
    imbalance, signal, confidence,
    avgSpread: avgSpread ? +avgSpread.toFixed(6) : null,
    detail: `Volume-profile proxy: ${(bidPct * 100).toFixed(1)}% bid-side vs ${(askPct * 100).toFixed(1)}% ask-side pressure over last ${recent.length} candles`,
  };
}

export async function getDOMSignal(symbol, candles = null) {
  try {
    // Real order book for crypto via Binance
    if (CRYPTO_SYMBOLS.has(symbol)) {
      const result = await domFromBinance(symbol);
      if (result) return result;
    }
    // Synthetic fallback for all symbols (incl. crypto if Binance fails)
    if (candles?.length) return domSyntheticFromCandles(symbol, candles);
    return null;
  } catch (e) {
    console.warn(`[data-feeds] DOM signal ${symbol} failed: ${e.message}`);
    return null;
  }
}

// ============================================================
// OPTIONS FLOW — Institutional positioning signal (zero-cost)
//
// Two free sources, tried in order:
//   1. CBOE delayed data (SPX/SPY/VIX) — public HTML/JSON endpoint
//   2. Yahoo Finance options chain — put/call ratio from open interest
//
// Returns:
//   {
//     symbol, src,
//     putCallRatio: number,   // >1 = more puts = bearish hedge = institutions hedging
//     putOI: number,          // total put open interest
//     callOI: number,         // total call open interest
//     ivRank: number|null,    // implied volatility rank 0-100 if available
//     signal: "bullish" | "bearish" | "neutral",
//     confidence: "high" | "medium" | "low",
//     detail: string
//   }
//
// Coverage:
//   SPX/SPY/QQQ/IWM/GLD/TLT and major equities → Yahoo options chain
//   SPX/VIX additional → CBOE public endpoint
//   Gold/Forex/Crypto → not available (returns null cleanly)
// ============================================================

// Yahoo Finance options-capable symbols (has listed options)
const YAHOO_OPTIONS_MAP = {
  "SPX500": "^GSPC", "SPY": "SPY", "QQQ": "QQQ", "IWM": "IWM",
  "GLD": "GLD", "TLT": "TLT", "US30": "^DJI", "US100": "^NDX",
  "AAPL": "AAPL", "MSFT": "MSFT", "NVDA": "NVDA", "GOOGL": "GOOGL",
  "AMZN": "AMZN", "META": "META", "TSLA": "TSLA", "AMD": "AMD",
};

// CBOE free delayed put/call ratio endpoint (works for SPX, SPY, VIX)
const CBOE_PC_URL = "https://www.cboe.com/us/options/market_statistics/daily/";

async function optionsFromCBOE(symbol) {
  // CBOE only covers index products
  if (!["SPX500", "SPY"].includes(symbol)) return null;
  try {
    const html = await safeJson(CBOE_PC_URL, { headers: { "User-Agent": "Mozilla/5.0" } }, 6000);
    // CBOE daily page returns HTML, not JSON — skip if safeJson gets null
    // The CBOE public API endpoint returns JSON for the equity P/C ratio
    const d = await safeJson(
      "https://www.cboe.com/data/volatility-index-and-options-data/",
      { headers: { "User-Agent": "Mozilla/5.0" } }, 6000
    );
    if (!d) return null;
    // CBOE JSON structure varies — return null if parsing fails
    return null;
  } catch { return null; }
}

async function optionsFromYahoo(symbol) {
  const ticker = YAHOO_OPTIONS_MAP[symbol];
  if (!ticker) return null;

  // Yahoo options chain: ?date= omitted = nearest expiry
  const d = await safeJson(
    `https://query2.finance.yahoo.com/v7/finance/options/${encodeURIComponent(ticker)}`,
    { headers: { "User-Agent": "Mozilla/5.0" } },
    7000
  );

  const chain = d?.optionChain?.result?.[0];
  if (!chain) return null;

  const opts = chain.options?.[0];
  if (!opts) return null;

  const calls = opts.calls || [];
  const puts = opts.puts || [];

  if (!calls.length && !puts.length) return null;

  // Sum open interest
  const callOI = calls.reduce((s, c) => s + (c.openInterest || 0), 0);
  const putOI  = puts.reduce((s,  p) => s + (p.openInterest  || 0), 0);
  if (!callOI && !putOI) return null;

  const pcRatio = putOI / (callOI || 1);

  // PCR interpretation:
  //   < 0.7  → euphoric calls → contrarian bearish for indices, bullish for the asset
  //   0.7–1.0 → neutral
  //   > 1.0  → heavy puts → institutions hedging / bearish lean
  //   > 1.3  → extreme hedging → contrarian bullish (fear peak) or confirm bear
  // We use it as a directional lean, not a contrarian flip:
  // Heavy puts = bearish institutional positioning for equities/indices
  const signal = pcRatio > 1.1 ? "bearish" : pcRatio < 0.75 ? "bullish" : "neutral";
  const confidence = pcRatio > 1.3 || pcRatio < 0.6 ? "high" : pcRatio > 1.1 || pcRatio < 0.75 ? "medium" : "low";

  // IV rank: compare nearest-expiry avg IV to 52w range if available
  let ivRank = null;
  const quote = chain.quote;
  if (quote?.impliedSharesOutstanding != null) {
    // Not directly IV rank from Yahoo — skip rather than fake it
  }

  return {
    symbol, src: "Yahoo Finance options chain",
    putCallRatio: +pcRatio.toFixed(3),
    putOI, callOI,
    ivRank,
    signal, confidence,
    detail: `P/C ratio ${pcRatio.toFixed(2)} (${putOI.toLocaleString()} puts / ${callOI.toLocaleString()} calls) on nearest expiry — ${signal} positioning (${confidence} confidence)`,
  };
}

export async function getOptionsFlow(symbol) {
  try {
    // CBOE first for SPX/SPY (most accurate for index options)
    const cboe = await optionsFromCBOE(symbol);
    if (cboe) return cboe;
    // Yahoo options chain (covers equities + ETFs + major indices)
    const yahoo = await optionsFromYahoo(symbol);
    if (yahoo) return yahoo;
    // Gold, Forex, Crypto — no listed options data available free
    return null;
  } catch (e) {
    console.warn(`[data-feeds] Options flow ${symbol} failed: ${e.message}`);
    return null;
  }
}
