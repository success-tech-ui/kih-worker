// ============================================================
// KIH Technical Analysis Engine
// REAL technical analysis from REAL OHLC candles — no guessing.
// Primary candle feed: Yahoo Finance (no key, no rate limit).
// Fallback: Twelve Data (used only for symbols Yahoo can't serve).
// ============================================================

import { getDOMSignal, getOptionsFlow } from "./_data-feeds.mjs";

import { ENV } from "../../shims/env.mjs";


const CFG = {
  get TD_KEY() { return ENV.TWELVE_DATA_KEY; },
};
// ---- Yahoo Finance symbol map ----
// KIH symbol → Yahoo Finance ticker.
// Yahoo Finance covers FX pairs (=X suffix), crypto (-USD suffix),
// futures (=F suffix), indices (^prefix), US stocks (direct), and
// many ETFs/commodities. No API key required.
const YAHOO_SYMBOL_MAP = {
  // ---- Forex (=X suffix) ----
  "EUR/USD": "EURUSD=X",
  "GBP/USD": "GBPUSD=X",
  "USD/JPY": "JPY=X",
  "USD/CHF": "CHF=X",
  "AUD/USD": "AUDUSD=X",
  "USD/CAD": "CAD=X",
  "NZD/USD": "NZDUSD=X",
  "USD/SGD": "SGD=X",
  "EUR/GBP": "EURGBP=X",
  "EUR/JPY": "EURJPY=X",
  "EUR/CAD": "EURCAD=X",
  "EUR/AUD": "EURAUD=X",
  "EUR/CHF": "EURCHF=X",
  "EUR/NZD": "EURNZD=X",
  "EUR/SEK": "EURSEK=X",
  "EUR/NOK": "EURNOK=X",
  "GBP/JPY": "GBPJPY=X",
  "GBP/CAD": "GBPCAD=X",
  "GBP/AUD": "GBPAUD=X",
  "GBP/CHF": "GBPCHF=X",
  "GBP/NZD": "GBPNZD=X",
  "AUD/JPY": "AUDJPY=X",
  "AUD/CAD": "AUDCAD=X",
  "AUD/NZD": "AUDNZD=X",
  "NZD/JPY": "NZDJPY=X",
  "USD/SEK": "SEK=X",
  "USD/NOK": "NOK=X",
  "USD/ZAR": "ZAR=X",
  "USD/BRL": "BRL=X",
  "USD/MXN": "MXN=X",
  "USD/TRY": "TRY=X",
  "USD/INR": "INR=X",
  "USD/THB": "THB=X",
  "USD/IDR": "IDR=X",
  "USD/MYR": "MYR=X",
  "USD/PHP": "PHP=X",
  "USD/HKD": "HKD=X",
  "USD/CNY": "CNY=X",
  "CAD/JPY": "CADJPY=X",
  "CHF/JPY": "CHFJPY=X",
  // ---- Metals (futures for real volume) ----
  "XAU/USD": "GC=F",
  "XAG/USD": "SI=F",
  "XCU/USD": "HG=F",
  "XPT/USD": "PL=F",
  "XPD/USD": "PA=F",
  "XAU/EUR": "GC=F",   // gold priced in EUR — use gold futures, close enough for TA
  "XAG/EUR": "SI=F",
  "XCU/EUR": "HG=F",
  // ---- Energies ----
  "USOIL":     "CL=F",
  "UKOIL":     "BZ=F",
  "NGAS":      "NG=F",
  "WTI/USD":   "CL=F",
  "USOIL/EUR": "CL=F",
  "NGAS/EUR":  "NG=F",
  // ---- Crypto (-USD suffix) ----
  "BTC/USD":   "BTC-USD",
  "ETH/USD":   "ETH-USD",
  "BNB/USD":   "BNB-USD",
  "SOL/USD":   "SOL-USD",
  "XRP/USD":   "XRP-USD",
  "ADA/USD":   "ADA-USD",
  "DOGE/USD":  "DOGE-USD",
  "AVAX/USD":  "AVAX-USD",
  "MATIC/USD": "MATIC-USD",
  "LTC/USD":   "LTC-USD",
  "XLM/USD":   "XLM-USD",
  "LINK/USD":  "LINK-USD",
  "UNI/USD":   "UNI-USD",
  "AAVE/USD":  "AAVE-USD",
  "SUSHI/USD": "SUSHI-USD",
  "CRV/USD":   "CRV-USD",
  "ARB/USD":   "ARB-USD",
  "OP/USD":    "OP-USD",
  "NEAR/USD":  "NEAR-USD",
  "ATOM/USD":  "ATOM-USD",
  "ALGO/USD":  "ALGO-USD",
  "VET/USD":   "VET-USD",
  "ICP/USD":   "ICP-USD",
  "MANA/USD":  "MANA-USD",
  "SAND/USD":  "SAND-USD",
  "GALA/USD":  "GALA-USD",
  "APT/USD":   "APT-USD",
  "SUI/USD":   "SUI-USD",
  "SEI/USD":   "SEI-USD",
  "JUP/USD":   "JUP-USD",
  // ---- Indices ----
  "SPX500":    "^GSPC",
  // ---- Leveraged ETFs (plain Yahoo equity tickers, no suffix needed) ----
  "UPRO":      "UPRO",   // ProShares UltraPro S&P 500 (3x)
  "NAS100":    "^NDX",
  "US30":      "^DJI",
  "US2000":    "^RUT",
  "EU50":      "^STOXX50E",
  "FRAX40":    "^FCHI",
  "DEUSTCH40": "^GDAXI",
  "UK100":     "^FTSE",
  "JPN225":    "^N225",
  "CHN50":     "^HSI",
  "HSTECH":    "^HSTECH",
  // ---- US Stocks (direct ticker) ----
  "AAPL": "AAPL", "MSFT": "MSFT", "GOOGL": "GOOGL", "META": "META",
  "AMZN": "AMZN", "NVDA": "NVDA", "TSLA": "TSLA", "IBM": "IBM",
  "INTC": "INTC", "CSCO": "CSCO", "JPM": "JPM", "BAC": "BAC",
  "WFC": "WFC", "GS": "GS", "BLK": "BLK", "JNJ": "JNJ",
  "UNH": "UNH", "PFE": "PFE", "ABBV": "ABBV", "MRK": "MRK",
  "XOM": "XOM", "CVX": "CVX", "COP": "COP", "WMT": "WMT",
  "KO": "KO", "MCD": "MCD", "NKE": "NKE", "HD": "HD",
  "COST": "COST", "BA": "BA", "GE": "GE", "CAT": "CAT",
  "DAL": "DAL", "T": "T", "VZ": "VZ", "DIS": "DIS",
  "NFLX": "NFLX", "V": "V", "MA": "MA", "AXP": "AXP",
  "CCI": "CCI", "KMI": "KMI", "PG": "PG", "RTX": "RTX",
  // ---- EU Stocks ----
  "LLOY": "LLOY.L", "HSBA": "HSBA.L", "AZN": "AZN.L",
  "GSK": "GSK.L", "SHEL": "SHEL.L", "BP": "BP.L",
  "RIO": "RIO.L", "BARC": "BARC.L", "SAP": "SAP.DE",
  "SIE": "SIE.DE", "VOW": "VOW3.DE", "BMW": "BMW.DE",
  "BAS": "BASF.DE", "MUV2": "MUV2.DE", "ADS": "ADS.DE",
  "ASML": "ASML.AS", "OR": "OR.PA", "MC": "MC.PA",
  "ENGI": "ENGI.PA", "NOVN": "NOVN.SW", "RHHBY": "RHHBY",
  // ---- ETFs ----
  "GLD": "GLD", "SLV": "SLV", "GLL": "GLL", "USO": "USO",
  "DBC": "DBC", "VTI": "VTI", "VOO": "VOO", "QQQ": "QQQ",
  "IWM": "IWM", "VEA": "VEA", "VWO": "VWO", "EWJ": "EWJ",
  "FXI": "FXI", "TLT": "TLT", "IEF": "IEF", "SHY": "SHY",
  "HYG": "HYG", "LQD": "LQD", "SCHD": "SCHD", "VYM": "VYM",
  // ---- Commodities (agricultural futures) ----
  "WHEAT":        "ZW=F",
  "CORN":         "ZC=F",
  "SOYBEAN":      "ZS=F",
  "COFFEE":       "KC=F",
  "SUGAR":        "SB=F",
  "COCOA":        "CC=F",
  "COTTON":       "CT=F",
  "ORANGE_JUICE": "OJ=F",
};

// Legacy volume-only map kept for backward compat (no longer used in main path)
const YAHOO_VOLUME_MAP = {
  "XAU/USD": "GC=F",
  "XAG/USD": "SI=F",
  "XPT/USD": "PL=F",
  "XPD/USD": "PA=F",
};

// Yahoo Finance interval map (Twelve Data → Yahoo)
const YAHOO_INTERVAL_MAP = {
  "1min":  "1m",
  "5min":  "5m",
  "15min": "15m",
  "30min": "30m",
  "1h":    "1h",
  "4h":    "4h",    // Yahoo doesn't have 4h; falls back gracefully
  "1day":  "1d",
};

// Fetch OHLCV candles from Yahoo Finance (query1 API — no key required).
// Returns oldest-first array of {time, open, high, low, close, volume}
// matching the same shape as fetchCandles() output.
async function fetchCandlesYahoo(yahooSymbol, tdInterval, outputsize = 200) {
  const yInterval = YAHOO_INTERVAL_MAP[tdInterval] || "1d";
  const isDaily = yInterval === "1d";

  // Map outputsize to a Yahoo range string.
  // Intraday ranges are capped by Yahoo's own limits per interval.
  const rangeMap = {
    "1m": "7d", "5m": "60d", "15m": "60d", "30m": "60d",
    "1h": "730d", "4h": "730d", "1d": "5y",
  };
  const range = rangeMap[yInterval] || "1y";

  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(yahooSymbol)}` +
    `?interval=${yInterval}&range=${range}&includePrePost=false`;

  const r = await fetch(url, {
    headers: { "User-Agent": "Mozilla/5.0" }  // Yahoo requires a UA header
  });
  if (!r.ok) throw new Error(`Yahoo Finance ${yahooSymbol} ${yInterval}: HTTP ${r.status}`);

  const j = await r.json();
  const result = j?.chart?.result?.[0];
  if (!result) throw new Error(`Yahoo Finance ${yahooSymbol}: no chart result returned`);

  const timestamps = result.timestamp || [];
  const q = result.indicators?.quote?.[0] || {};
  if (!timestamps.length) throw new Error(`Yahoo Finance ${yahooSymbol}: empty timestamps`);

  // ---- Timestamp alignment: UTC -> NY local ----
  // Yahoo returns Unix timestamps in UTC. Twelve Data returns datetimes in
  // exchange-local time. For COMEX metals (NY session) that is America/New_York:
  //   UTC-4 in summer (EDT), UTC-5 in winter (EST).
  // We shift Yahoo timestamps into NY local so "YYYY-MM-DD HH:MM" keys match
  // what Twelve Data writes on intraday candles, fixing the 4h/1h/etc. proxy fallback.
  function nyOffsetMinutes(utcMs) {
    const year = new Date(utcMs).getUTCFullYear();
    // DST start: second Sunday of March at 07:00 UTC
    const dstStart = new Date(Date.UTC(year, 2, 1));
    dstStart.setUTCDate(1 + (7 - dstStart.getUTCDay()) % 7 + 7);
    dstStart.setUTCHours(7, 0, 0, 0);
    // DST end: first Sunday of November at 06:00 UTC
    const dstEnd = new Date(Date.UTC(year, 10, 1));
    dstEnd.setUTCDate(1 + (7 - dstEnd.getUTCDay()) % 7);
    dstEnd.setUTCHours(6, 0, 0, 0);
    return (utcMs >= dstStart.getTime() && utcMs < dstEnd.getTime()) ? -240 : -300;
  }

  const pad = n => String(n).padStart(2, "0");

  // ---- Partial candle guard ----
  // Yahoo's most-recent bar is the currently-open (incomplete) candle. Its
  // volume is only contracts traded SO FAR — not the full session total.
  // Including it inflates the volumeConfirm ratio vs a 20-bar avg of closed
  // sessions, producing the bogus "6.3x avg" daily spike the committee saw.
  // We drop any bar whose session has not yet closed.
  const nowMs = Date.now();
  const intervalMs = {
    "1m": 60e3, "5m": 300e3, "15m": 900e3, "30m": 1800e3,
    "1h": 3600e3, "4h": 14400e3, "1d": 86400e3,
  }[yInterval] || 3600e3;

  function isPartialBar(tsUnix) {
    const tsMs = tsUnix * 1000;
    if (isDaily) {
      // Daily: drop if bar's NY-local date === today's NY-local date
      const off = nyOffsetMinutes(tsMs) * 60e3;
      const barDay = new Date(tsMs + off).toISOString().slice(0, 10);
      const nowDay = new Date(nowMs + nyOffsetMinutes(nowMs) * 60e3).toISOString().slice(0, 10);
      return barDay === nowDay;
    }
    // Intraday: drop if bar opened less than one interval-width ago (still live)
    return (nowMs - tsMs) < intervalMs;
  }

  const raw = timestamps
    .map((ts, i) => {
      if (isPartialBar(ts)) return null;  // skip open/partial candle

      const o = q.open?.[i], h = q.high?.[i], l = q.low?.[i],
            c = q.close?.[i], v = q.volume?.[i];
      if (o == null || h == null || l == null || c == null) return null;

      // Shift UTC timestamp -> NY local to match Twelve Data datetime strings
      const tsMs   = ts * 1000;
      const offset = nyOffsetMinutes(tsMs);
      const local  = new Date(tsMs + offset * 60e3);
      const time   = `${local.getUTCFullYear()}-${pad(local.getUTCMonth() + 1)}-${pad(local.getUTCDate())}` +
                     ` ${pad(local.getUTCHours())}:${pad(local.getUTCMinutes())}:${pad(local.getUTCSeconds())}`;

      return { time, open: o, high: h, low: l, close: c,
               volume: (v != null && v > 0) ? v : null,
               rangeVol: +(h - l).toFixed(8) };
    })
    .filter(Boolean);

  return raw.slice(-outputsize);
}

// ---- Candle fetch ----
// PRIMARY: Yahoo Finance (no key, no rate limit, covers 95%+ of the asset universe).
// FALLBACK: Twelve Data (only used when symbol has no Yahoo mapping).
// Returns oldest-first array of {time, open, high, low, close, volume}.
export async function fetchCandles(symbol, interval = "1day", outputsize = 200) {
  const yahooTicker = YAHOO_SYMBOL_MAP[symbol];

  // ---- Path A: Yahoo Finance (preferred) ----
  if (yahooTicker) {
    try {
      const candles = await fetchCandlesYahoo(yahooTicker, interval, outputsize);
      if (candles && candles.length > 0) {
        candles._dataSource = "Yahoo Finance";
        console.log("[fetchCandles] Yahoo OK:", symbol, interval, candles.length, "bars");
        return candles;
      }
      console.log("[fetchCandles] Yahoo returned 0 bars for", symbol, interval, "- falling back");
    } catch (e) {
      console.log("[fetchCandles] Yahoo error for", symbol, yahooTicker, interval, "-", e.message, "- trying Twelve Data fallback");
    }
  } else {
    console.log("[fetchCandles] No Yahoo mapping for", symbol, "- going straight to Twelve Data");
  }

  // ---- Path B: Twelve Data fallback ----
  // Used when: (a) symbol has no Yahoo mapping, or (b) Yahoo returned an error/empty.
  if (!CFG.TD_KEY) {
    throw new Error(
      "candles " + symbol + " " + interval + ": no Yahoo ticker mapped and TWELVE_DATA_KEY not set"
    );
  }

  const maxRetries = 3;
  const initialDelay = 1000;

  for (let attempt = 0; attempt < maxRetries; attempt++) {
    try {
      const url = "https://api.twelvedata.com/time_series?symbol=" +
        encodeURIComponent(symbol) +
        "&interval=" + interval +
        "&outputsize=" + outputsize +
        "&apikey=" + CFG.TD_KEY;
      const r = await fetch(url);

      if (r.status === 429) {
        if (attempt < maxRetries - 1) {
          const delay = initialDelay * Math.pow(2, attempt);
          console.log("[fetchCandles] TD rate-limited for", symbol, interval, "- retrying in", delay + "ms");
          await new Promise(resolve => setTimeout(resolve, delay));
          continue;
        }
        throw new Error("candles " + symbol + " " + interval + ": Rate limited (429) after " + maxRetries + " retries");
      }

      const j = await r.json();
      if (j.status === "error" || !j.values) {
        throw new Error("candles " + symbol + " " + interval + ": " + (j.message || "no data"));
      }

      const candles = j.values.map(v => {
        const high = parseFloat(v.high), low = parseFloat(v.low);
        const rawVol = v.volume != null ? parseFloat(v.volume) : null;
        return {
          time: v.datetime,
          open: parseFloat(v.open), high, low, close: parseFloat(v.close),
          volume: (rawVol != null && rawVol > 0) ? rawVol : null,
          rangeVol: +(high - low).toFixed(8)
        };
      }).reverse();

      candles._dataSource = "Twelve Data";
      return candles;

    } catch (error) {
      console.log("[fetchCandles] TD attempt", (attempt + 1) + "/" + maxRetries, "failed for", symbol, interval + ":", error.message);
      if (attempt === maxRetries - 1) throw error;
      const delay = initialDelay * Math.pow(2, attempt);
      await new Promise(resolve => setTimeout(resolve, delay));
    }
  }
}

// ---- Core indicator math (all computed from closes/highs/lows) ----
const closes = c => c.map(x => x.close);
const highs = c => c.map(x => x.high);
const lows = c => c.map(x => x.low);

export function sma(values, period) {
  if (values.length < period) return null;
  const slice = values.slice(-period);
  return slice.reduce((a, b) => a + b, 0) / period;
}

export function ema(values, period) {
  if (values.length < period) return null;
  const k = 2 / (period + 1);
  let e = values.slice(0, period).reduce((a, b) => a + b, 0) / period;
  for (let i = period; i < values.length; i++) e = values[i] * k + e * (1 - k);
  return e;
}

// Wilder's RSI
export function rsi(candles, period = 14) {
  const c = closes(candles);
  if (c.length < period + 1) return null;
  let gains = 0, losses = 0;
  for (let i = 1; i <= period; i++) {
    const d = c[i] - c[i - 1];
    if (d >= 0) gains += d; else losses -= d;
  }
  let ag = gains / period, al = losses / period;
  for (let i = period + 1; i < c.length; i++) {
    const d = c[i] - c[i - 1];
    ag = (ag * (period - 1) + (d > 0 ? d : 0)) / period;
    al = (al * (period - 1) + (d < 0 ? -d : 0)) / period;
  }
  if (al === 0) return 100;
  const rs = ag / al;
  return +(100 - 100 / (1 + rs)).toFixed(2);
}

export function macd(candles, fast = 12, slow = 26, signal = 9) {
  const c = closes(candles);
  if (c.length < slow + signal) return null;
  // build EMA series for fast and slow, then signal off the MACD line
  const emaSeries = (vals, p) => {
    const k = 2 / (p + 1); const out = [];
    let e = vals.slice(0, p).reduce((a, b) => a + b, 0) / p; out[p - 1] = e;
    for (let i = p; i < vals.length; i++) { e = vals[i] * k + e * (1 - k); out[i] = e; }
    return out;
  };
  const ef = emaSeries(c, fast), es = emaSeries(c, slow);
  const macdLine = c.map((_, i) => (ef[i] != null && es[i] != null) ? ef[i] - es[i] : null).filter(x => x != null);
  const sig = emaSeries(macdLine, signal);
  const line = macdLine[macdLine.length - 1];
  const sigVal = sig[sig.length - 1];
  return { macd: +line.toFixed(5), signal: +sigVal.toFixed(5), histogram: +(line - sigVal).toFixed(5),
    cross: line >= sigVal ? "bullish" : "bearish" };
}

export function bollinger(candles, period = 20, mult = 2) {
  const c = closes(candles);
  if (c.length < period) return null;
  const slice = c.slice(-period);
  const mid = slice.reduce((a, b) => a + b, 0) / period;
  const variance = slice.reduce((a, b) => a + (b - mid) ** 2, 0) / period;
  const sd = Math.sqrt(variance);
  const price = c[c.length - 1];
  const upper = mid + mult * sd, lower = mid - mult * sd;
  const pctB = (price - lower) / (upper - lower); // 0=lower band, 1=upper
  return { upper: +upper.toFixed(5), mid: +mid.toFixed(5), lower: +lower.toFixed(5),
    pctB: +pctB.toFixed(2), position: pctB > 1 ? "above upper" : pctB < 0 ? "below lower" : pctB > 0.8 ? "near upper" : pctB < 0.2 ? "near lower" : "mid" };
}

// ATR — true volatility, used for honest stop distance.
export function atr(candles, period = 14) {
  if (candles.length < period + 1) return null;
  const trs = [];
  for (let i = 1; i < candles.length; i++) {
    const h = candles[i].high, l = candles[i].low, pc = candles[i - 1].close;
    trs.push(Math.max(h - l, Math.abs(h - pc), Math.abs(l - pc)));
  }
  const slice = trs.slice(-period);
  return +(slice.reduce((a, b) => a + b, 0) / period).toFixed(5);
}

// ADX — Wilder's trend-STRENGTH gauge (not direction). The single most useful
// piece of missing context: it tells the committee whether trend-following
// signals are even worth trusting. <20 = no trend (trend signals unreliable,
// favor mean-reversion/range tactics); 20-25 = developing; >25 = trending;
// >40 = strong. Standard, widely-validated; not a magic edge — just regime info.
export function adx(candles, period = 14) {
  if (candles.length < period * 2 + 1) return null;
  let trs = [], plusDM = [], minusDM = [];
  for (let i = 1; i < candles.length; i++) {
    const h = candles[i].high, l = candles[i].low, ph = candles[i-1].high, pl = candles[i-1].low, pc = candles[i-1].close;
    trs.push(Math.max(h - l, Math.abs(h - pc), Math.abs(l - pc)));
    const up = h - ph, down = pl - l;
    plusDM.push(up > down && up > 0 ? up : 0);
    minusDM.push(down > up && down > 0 ? down : 0);
  }
  // Wilder smoothing
  const wilder = (arr) => {
    let v = arr.slice(0, period).reduce((a,b)=>a+b,0);
    const out = [v];
    for (let i = period; i < arr.length; i++) { v = v - v/period + arr[i]; out.push(v); }
    return out;
  };
  const trS = wilder(trs), pS = wilder(plusDM), mS = wilder(minusDM);
  const dx = [];
  for (let i = 0; i < trS.length; i++) {
    const pDI = 100 * pS[i] / trS[i], mDI = 100 * mS[i] / trS[i];
    const sum = pDI + mDI;
    dx.push(sum === 0 ? 0 : 100 * Math.abs(pDI - mDI) / sum);
  }
  if (dx.length < period) return null;
  const adxVal = dx.slice(-period).reduce((a,b)=>a+b,0) / period;
  const last = trS.length - 1;
  const pDI = 100 * pS[last] / trS[last], mDI = 100 * mS[last] / trS[last];
  return { adx: +adxVal.toFixed(2), plusDI: +pDI.toFixed(2), minusDI: +mDI.toFixed(2),
    regime: adxVal < 20 ? "no-trend" : adxVal < 25 ? "developing" : adxVal < 40 ? "trending" : "strong-trend" };
}

// Volume confirmation — is the latest move backed by participation? A breakout
// on below-average volume is suspect. Returns the latest volume vs its average
// and a simple confirmed/weak flag.
//
// Twelve Data omits real volume for FX pairs and metals. When that happens we
// fall back to candle range (high − low) as a participation proxy — standard
// practice in FX (MT4/MT5 uses the same approach). Results are labelled
// "range proxy" so the reader knows exactly what they're looking at.
export function volumeConfirm(candles, period = 20) {
  // Prefer real volume; fall back to rangeVol proxy.
  const hasRealVol = candles.some(c => c.volume != null && c.volume > 0);
  const synthetic = !hasRealVol;

  const vols = hasRealVol
    ? candles.map(c => c.volume).filter(v => v != null && v > 0)
    : candles.map(c => c.rangeVol).filter(v => v != null && v > 0);

  if (vols.length < period + 1) return null;
  const recent = vols.slice(-period);
  const avg = recent.reduce((a, b) => a + b, 0) / period;
  const last = vols[vols.length - 1];
  if (!avg) return null;
  const ratio = last / avg;
  const state = ratio >= 1.5 ? "high" : ratio >= 0.8 ? "normal" : "low";
  const note = ratio < 0.8
    ? "move on below-average range activity — weaker confirmation"
    : "range activity supports the move";
  // Surface Yahoo Finance source label when candles were enriched with
  // real futures volume. The _volumeSource tag is set by fetchCandles().
  const yahooSource = candles._volumeSource || null;
  return {
    lastVolume: +last.toFixed(6),
    avgVolume: +avg.toFixed(6),
    ratio: +ratio.toFixed(2),
    state,
    note,
    synthetic,  // true = range proxy, false = real tick/contract volume
    source: synthetic
      ? "range proxy (high−low; FX/metals standard)"
      : yahooSource || "real volume"
  };
}

// ---- Market structure: swing highs/lows, trend, BOS/CHoCH ----
export function swings(candles, lookback = 2) {
  const sh = [], sl = [];
  for (let i = lookback; i < candles.length - lookback; i++) {
    let isHigh = true, isLow = true;
    for (let j = 1; j <= lookback; j++) {
      // strict pivot: higher than neighbors on the left, >= on the right (or vice
      // versa) avoids missing swings when adjacent candles share a high/low.
      if (!(candles[i].high > candles[i - j].high) || !(candles[i].high >= candles[i + j].high)) isHigh = false;
      if (!(candles[i].low < candles[i - j].low) || !(candles[i].low <= candles[i + j].low)) isLow = false;
    }
    if (isHigh) sh.push({ idx: i, price: candles[i].high });
    if (isLow) sl.push({ idx: i, price: candles[i].low });
  }
  return { swingHighs: sh, swingLows: sl };
}

export function structure(candles) {
  const { swingHighs, swingLows } = swings(candles);
  const lastHighs = swingHighs.slice(-2), lastLows = swingLows.slice(-2);
  let trend = "ranging";
  if (lastHighs.length === 2 && lastLows.length === 2) {
    const hh = lastHighs[1].price > lastHighs[0].price;
    const hl = lastLows[1].price > lastLows[0].price;
    const lh = lastHighs[1].price < lastHighs[0].price;
    const ll = lastLows[1].price < lastLows[0].price;
    if (hh && hl) trend = "uptrend (HH/HL)";
    else if (lh && ll) trend = "downtrend (LH/LL)";
  }
  const recentHigh = swingHighs.length ? swingHighs[swingHighs.length - 1].price : null;
  const recentLow = swingLows.length ? swingLows[swingLows.length - 1].price : null;
  const price = candles[candles.length - 1].close;
  // BOS: price closed beyond the most recent swing in trend direction.
  let event = "none";
  if (recentHigh && price > recentHigh) event = "BOS up (broke swing high)";
  else if (recentLow && price < recentLow) event = "BOS down (broke swing low)";
  return { trend, recentSwingHigh: recentHigh, recentSwingLow: recentLow, event,
    swingHighCount: swingHighs.length, swingLowCount: swingLows.length };
}

// Dealing range + premium/discount (last meaningful swing high to swing low).
export function dealingRange(candles) {
  const { swingHighs, swingLows } = swings(candles);
  if (!swingHighs.length || !swingLows.length) return null;
  const hi = Math.max(...swingHighs.slice(-3).map(s => s.price));
  const lo = Math.min(...swingLows.slice(-3).map(s => s.price));
  const mid = (hi + lo) / 2;
  const price = candles[candles.length - 1].close;
  return { high: +hi.toFixed(5), low: +lo.toFixed(5), mid: +mid.toFixed(5),
    zone: price > mid ? "premium (favors shorts)" : "discount (favors longs)",
    pctOfRange: +(((price - lo) / (hi - lo)) * 100).toFixed(1) };
}

// ---- Candlestick patterns (factual, from the last few candles) ----
export function candlePatterns(candles) {
  if (candles.length < 3) return [];
  const out = [];
  const a = candles[candles.length - 3], b = candles[candles.length - 2], c = candles[candles.length - 1];
  const body = x => Math.abs(x.close - x.open);
  const range = x => x.high - x.low;
  const upWick = x => x.high - Math.max(x.open, x.close);
  const dnWick = x => Math.min(x.open, x.close) - x.low;
  const bull = x => x.close > x.open, bear = x => x.close < x.open;

  // Engulfing
  if (bear(b) && bull(c) && c.close >= b.open && c.open <= b.close) out.push("bullish engulfing");
  if (bull(b) && bear(c) && c.open >= b.close && c.close <= b.open) out.push("bearish engulfing");
  // Pin bars / hammers
  if (range(c) > 0 && dnWick(c) > body(c) * 2 && upWick(c) < body(c)) out.push("hammer / bullish pin");
  if (range(c) > 0 && upWick(c) > body(c) * 2 && dnWick(c) < body(c)) out.push("shooting star / bearish pin");
  // Doji
  if (range(c) > 0 && body(c) <= range(c) * 0.1) out.push("doji (indecision)");
  // Inside bar
  if (c.high < b.high && c.low > b.low) out.push("inside bar (compression)");
  // Morning/evening star (simplified)
  if (bear(a) && body(b) < body(a) * 0.5 && bull(c) && c.close > (a.open + a.close) / 2) out.push("morning star (bullish reversal)");
  if (bull(a) && body(b) < body(a) * 0.5 && bear(c) && c.close < (a.open + a.close) / 2) out.push("evening star (bearish reversal)");
  return out;
}

// ---- Liquidity: equal highs/lows + recent session extremes ----
export function liquidity(candles) {
  const { swingHighs, swingLows } = swings(candles);
  const tol = (candles[candles.length - 1].close) * 0.0008; // ~8bp equal-level tolerance
  const eqHighs = [], eqLows = [];
  for (let i = 1; i < swingHighs.length; i++)
    if (Math.abs(swingHighs[i].price - swingHighs[i - 1].price) <= tol) eqHighs.push(+swingHighs[i].price.toFixed(5));
  for (let i = 1; i < swingLows.length; i++)
    if (Math.abs(swingLows[i].price - swingLows[i - 1].price) <= tol) eqLows.push(+swingLows[i].price.toFixed(5));
  const recent = candles.slice(-20);
  return {
    equalHighs: [...new Set(eqHighs)].slice(-3),
    equalLows: [...new Set(eqLows)].slice(-3),
    recentHigh: +Math.max(...recent.map(c => c.high)).toFixed(5),
    recentLow: +Math.min(...recent.map(c => c.low)).toFixed(5)
  };
}

// ---- RSI divergence at the most recent swing ----
export function rsiDivergence(candles, period = 14) {
  const { swingHighs, swingLows } = swings(candles);
  if (swingHighs.length < 2 && swingLows.length < 2) return "none";
  // compute RSI series
  const c = closes(candles); if (c.length < period + 2) return "none";
  const rsiAt = (idx) => rsi(candles.slice(0, idx + 1), period);
  // bearish div: higher price high, lower RSI high
  if (swingHighs.length >= 2) {
    const [p, q] = swingHighs.slice(-2);
    const rp = rsiAt(p.idx), rq = rsiAt(q.idx);
    if (rp != null && rq != null && q.price > p.price && rq < rp) return "bearish divergence (price HH, RSI LH)";
  }
  if (swingLows.length >= 2) {
    const [p, q] = swingLows.slice(-2);
    const rp = rsiAt(p.idx), rq = rsiAt(q.idx);
    if (rp != null && rq != null && q.price < p.price && rq > rp) return "bullish divergence (price LL, RSI HL)";
  }
  return "none";
}

// ---- Breakout & Retest detector ----
// The PROVEN version waits for three things, in order: (1) price breaks a clear
// level, (2) price closes back to RETEST that level, (3) it HOLDS (rejects) the
// retest. Entering on the break itself is the amateur version that gets faked
// out; entering on the confirmed retest-hold is the version with an edge.
export function breakoutRetest(candles, lookback = 40) {
  if (candles.length < lookback + 5) return { state: "insufficient-data" };
  const recent = candles.slice(-lookback);
  const last = candles[candles.length - 1];
  const px = last.close;
  const priorHigh = Math.max(...recent.slice(0, -5).map(c => c.high));
  const priorLow  = Math.min(...recent.slice(0, -5).map(c => c.low));
  const tol = px * 0.0015; // ~15bp retest tolerance
  const last5 = candles.slice(-5);
  const brokeUp = last5.some(c => c.close > priorHigh);
  const brokeDown = last5.some(c => c.close < priorLow);
  if (brokeUp) {
    const retesting = Math.abs(last.low - priorHigh) <= tol || (last.low <= priorHigh && px > priorHigh);
    const held = px > priorHigh && last.close > last.open;
    return { direction: "Long", level: +priorHigh.toFixed(5),
      state: held && retesting ? "retest-held (GO candidate)" : retesting ? "retesting (WAIT for hold)" : "broken-no-retest-yet (WAIT)",
      note: "Long only AFTER price breaks above, retests the level, and holds." };
  }
  if (brokeDown) {
    const retesting = Math.abs(last.high - priorLow) <= tol || (last.high >= priorLow && px < priorLow);
    const held = px < priorLow && last.close < last.open;
    return { direction: "Short", level: +priorLow.toFixed(5),
      state: held && retesting ? "retest-held (GO candidate)" : retesting ? "retesting (WAIT for hold)" : "broken-no-retest-yet (WAIT)",
      note: "Short only AFTER price breaks below, retests the level, and holds." };
  }
  return { state: "no-breakout", levels: { resistance: +priorHigh.toFixed(5), support: +priorLow.toFixed(5) } };
}

// ---- Opening Range Breakout (ORB) ----
// Define the high/low of the session's opening range, then trade a CONFIRMED
// break (a CLOSE beyond the range, not just a wick), early in the session.
// Best on intraday TFs (5m/15m). Whipsaw of both sides = stand aside.
//
// IMPORTANT: this must be anchored to the actual session-open clock time, not
// "however many candles happen to be first in whatever window we grabbed."
// Twelve Data returns datetimes in exchange-local time by default, which for
// this watchlist (FX, metals, indices-via-ETF, equities) is the NY session —
// so 09:30 is the open. windowMinutes is how much of the open we treat as
// "the range" before watching for the confirmed break.
export function openingRange(candles, opts = {}) {
  const sessionOpen = opts.sessionOpen || "09:30";       // HH:MM, exchange-local
  const windowMinutes = opts.windowMinutes || 30;         // first 30 min = the range
  if (!candles.length) return { state: "insufficient-data" };

  const lastTime = candles[candles.length - 1].time || "";
  const today = lastTime.slice(0, 10); // "YYYY-MM-DD" portion of the latest candle
  if (!today) return { state: "insufficient-data", note: "Candles missing timestamps — cannot anchor to session open." };

  const [oh, om] = sessionOpen.split(":").map(Number);
  const endMin = oh * 60 + om + windowMinutes;
  const sessionStart = `${today} ${sessionOpen}:00`;
  const sessionEnd = `${today} ${String(Math.floor(endMin / 60)).padStart(2, "0")}:${String(endMin % 60).padStart(2, "0")}:00`;

  const todays = candles.filter(c => (c.time || "").startsWith(today));
  const range = todays.filter(c => c.time >= sessionStart && c.time < sessionEnd);
  if (!range.length) {
    return { state: "insufficient-data",
      note: `No candles fall inside the ${sessionOpen}–${sessionEnd.slice(11, 16)} session-open window for ${today} (asset may be outside active hours, market hasn't opened yet today, or candle history doesn't reach back that far).` };
  }
  const after = todays.filter(c => c.time >= sessionEnd);
  const orHigh = Math.max(...range.map(c => c.high));
  const orLow  = Math.min(...range.map(c => c.low));
  const closedAbove = after.some(c => c.close > orHigh);
  const closedBelow = after.some(c => c.close < orLow);

  let state = "inside-range (no signal)", direction = null;
  if (!after.length) state = "inside-range (opening window not yet elapsed)";
  if (closedAbove && !closedBelow) { state = "broke-above (Long bias)"; direction = "Long"; }
  else if (closedBelow && !closedAbove) { state = "broke-below (Short bias)"; direction = "Short"; }
  else if (closedAbove && closedBelow) { state = "whipsaw both sides — AVOID"; }

  return { orHigh: +orHigh.toFixed(5), orLow: +orLow.toFixed(5), direction, state,
    sessionDate: today, sessionWindow: `${sessionOpen}-${sessionEnd.slice(11, 16)}`,
    note: "ORB needs a CLOSE beyond the opening range, early in the session. Whipsaw = stand aside." };
}

// ---- Full analysis bundle for one symbol across timeframes ----
// Twelve Data interval strings and how many candles to pull for each.
// Lower timeframes need fewer candles (recent action); higher need more for EMAs.
const TF_SPEC = {
  // sizes >= 250 so EMA200 and ADX (need ~200 / ~29+ bars) always compute.
  // Still ONE API call per timeframe — bigger outputsize doesn't cost more calls.
  "1min":  { interval: "1min",  size: 260, key: "m1",  label: "1-MIN" },
  "5min":  { interval: "5min",  size: 260, key: "m5",  label: "5-MIN" },
  "15min": { interval: "15min", size: 260, key: "m15", label: "15-MIN" },
  "30min": { interval: "30min", size: 260, key: "m30", label: "30-MIN" },
  "1h":    { interval: "1h",    size: 260, key: "h1",  label: "1-HOUR" },
  "4h":    { interval: "4h",    size: 260, key: "h4",  label: "4-HOUR" },
  "1day":  { interval: "1day",  size: 260, key: "daily", label: "DAILY" },
};

// Default set: the full professional stack, highest to lowest.
// NOTE: each timeframe = 1 API call. All 7 = 7 calls per symbol. On Twelve
// Data's free tier (~8/min) that's basically one symbol per minute. Pass a
// smaller `timeframes` array (or set TA_TIMEFRAMES env) to stay in budget.
export const ALL_TIMEFRAMES = ["1day", "4h", "1h", "30min", "15min", "5min", "1min"];

function selectedTimeframes(explicit) {
  if (Array.isArray(explicit) && explicit.length) return explicit.filter(t => TF_SPEC[t]);
  const env = (ENV.TA_TIMEFRAMES || "").split(",").map(s => s.trim()).filter(Boolean).filter(t => TF_SPEC[t]);
  if (env.length) return env;
  // Sensible default if nothing specified: daily + 4h + 1h + 15min + 5min
  // (covers higher-timeframe bias down to entry timing). 5min is included
  // specifically so the ORB engine — which only ever fires on 5m/15m — has
  // real candles to read on a normal scan run, instead of always landing on
  // "not-applicable" for 5-MIN because that timeframe was never fetched.
  return ["1day", "4h", "1h", "15min", "5min"];
}

export function timeframeReport(candles, tf, opts = {}) {
  const orbEligible = tf === "5min" || tf === "15min";
  const recencyBars = opts.recencyBars ?? 5;
  return {
    candles: candles.length,
    lastClose: candles[candles.length - 1].close,
    rsi: rsi(candles),
    rsiDivergence: rsiDivergence(candles),
    macd: macd(candles),
    bollinger: bollinger(candles),
    atr: atr(candles),
    adx: adx(candles),                 // trend strength + regime
    volume: volumeConfirm(candles),    // participation behind the move (null if no volume data)
    ema20: ema(closes(candles), 20) ? +ema(closes(candles), 20).toFixed(5) : null,
    ema50: ema(closes(candles), 50) ? +ema(closes(candles), 50).toFixed(5) : null,
    ema200: ema(closes(candles), 200) ? +ema(closes(candles), 200).toFixed(5) : null,
    structure: structure(candles),
    dealingRange: dealingRange(candles),
    liquidity: liquidity(candles),
    breakoutRetest: breakoutRetest(candles),
    openingRange: orbEligible ? openingRange(candles) : { state: "not-applicable (ORB is 5m/15m only)" },
    candlePatterns: candlePatterns(candles),
    // ---- ORDER-FLOW / INSTITUTIONAL CONCEPTS ----
    orderBlocks: orderBlocks(candles),
    fairValueGaps: fairValueGaps(candles),
    liquiditySweeps: liquiditySweeps(candles, 60, recencyBars),
    // ---- ADVANCED ORDER-FLOW (June 2026 upgrade) ----
    mss: marketStructureShift(candles, 80, recencyBars),
    breakerBlocks: breakerBlocks(candles),
    ifvg: inversionFVG(candles),
    ote: oteZone(candles),
    openingGaps: openingGaps(candles),
    powerOfThree: powerOfThree(candles),
    powerOfThreeFramework: powerOfThreeFramework(candles),
    drawOnLiquidity: drawOnLiquidity(candles),
    killzone: killzoneNow(),
    // ---- ORDER-FLOW DEPTH UPGRADE (V4.3) ----
    cbdr: cbdr(candles),
    silverBullet: silverBulletModel(candles),
  };
}

// Upgraded analyzeSymbol with HTF top-down confirmation baked in
export async function analyzeSymbol(symbol, opts = {}) {
  const out = { symbol };
  const tfs = selectedTimeframes(opts.timeframes);
  out.timeframes = {};
  
  // No pacing needed — Yahoo Finance is the primary feed with no rate limits.
  // Pace is kept as a parameter for backward compat but defaults to 0.
  const pace = opts.pace !== undefined ? opts.pace : 0;

  let dailyCandles = null; // captured for DOM synthetic proxy — no extra fetch needed

  for (const tf of tfs) {
    const spec = TF_SPEC[tf];
    try {
      const candles = await fetchCandles(symbol, spec.interval, opts.size || spec.size);
      out.timeframes[spec.key] = { ...timeframeReport(candles, tf), timeframe: tf, label: spec.label };
      // Set price from the first successful timeframe
      if (tf === "1day" || out.price == null) out.price = candles[candles.length - 1].close;
      // Capture daily candles for DOM synthetic proxy (free — already fetched)
      if (tf === "1day") dailyCandles = candles;
    } catch (e) {
      out.timeframes[spec.key] = { timeframe: tf, label: spec.label, error: e.message };
    }
    // Add delay between timeframe fetches to avoid rate limiting
    if (pace > 0) await new Promise(r => setTimeout(r, pace));
  }
  
  // Fallback: If no price was set (all fetches failed), try to extract from timeframe reports
  if (out.price == null) {
    for (const [key, tf] of Object.entries(out.timeframes)) {
      if (tf.close != null) {
        out.price = tf.close; // Use the most recent close from any available timeframe
        console.log(`[analyzeSymbol] Extracted price from ${tf.label}: ${out.price}`);
        break;
      }
    }
  }
  
  // HTF top-down confirmation (runs on the already-fetched TF data — no extra API calls)
  out.htfTopDown = htfTopDown(out.timeframes);

  // ---- DOM + Options flow (parallel, non-blocking, zero cost) ----
  // DOM: real Binance order book for crypto; synthetic candle-volume proxy for everything else.
  // Options: Yahoo Finance nearest-expiry P/C ratio for equities/ETFs/indices; null for metals/forex/crypto.
  // Both run in parallel, failures are silent — never block the analysis.
  const [domSignal, optionsFlow] = await Promise.allSettled([
    getDOMSignal(symbol, dailyCandles),
    getOptionsFlow(symbol),
  ]);

  out.domSignal    = domSignal.status    === "fulfilled" ? domSignal.value    : null;
  out.optionsFlow  = optionsFlow.status  === "fulfilled" ? optionsFlow.value  : null;

  if (out.domSignal)   console.log(`[analyzeSymbol] DOM ${symbol}: ${out.domSignal.signal} (${out.domSignal.confidence}) via ${out.domSignal.src}`);
  if (out.optionsFlow) console.log(`[analyzeSymbol] Options ${symbol}: PCR ${out.optionsFlow.putCallRatio} → ${out.optionsFlow.signal} (${out.optionsFlow.confidence})`);

  return out;
}

// ============================================================
// ORDER-FLOW / INSTITUTIONAL CONCEPTS — appended to _ta.mjs
// Order Blocks · Fair Value Gaps · Liquidity Sweeps
// HTF Top-Down Confirmation · Position Context
// ============================================================

// ---- ORDER BLOCKS ----
// An order block is the LAST opposing candle before a strong impulsive move.
// Bullish OB = last bearish candle before a bullish surge.
// Bearish OB = last bullish candle before a bearish drop.
// Institutions re-enter at these zones; price often returns to fill them.
// We require the impulse to be at least 2× the OB candle's body to qualify.
export function orderBlocks(candles, lookback = 60) {
  if (candles.length < 10) return { bullish: [], bearish: [] };
  const recent = candles.slice(-Math.min(lookback, candles.length));
  const bull = [], bear = [];

  for (let i = 1; i < recent.length - 2; i++) {
    const c = recent[i];
    const bodySize = Math.abs(c.close - c.open);
    if (bodySize === 0) continue;

    // Look ahead at the next 3 candles to see if there's an impulse
    const nextCandles = recent.slice(i + 1, i + 4);
    if (!nextCandles.length) continue;

    const impulseUp = nextCandles.filter(n => n.close > n.open)
      .reduce((max, n) => Math.max(max, n.high - n.low), 0);
    const impulseDown = nextCandles.filter(n => n.close < n.open)
      .reduce((max, n) => Math.max(max, n.high - n.low), 0);

    // Bullish OB: bearish candle followed by a strong bullish impulse
    if (c.close < c.open && impulseUp >= bodySize * 2) {
      const priceNow = recent[recent.length - 1].close;
      const inZone = priceNow >= c.low && priceNow <= c.high;
      const mitigated = recent.slice(i + 1).some(n => n.low < c.low);
      if (!mitigated) {
        bull.push({
          type: "bullish",
          high: +c.high.toFixed(5),
          low: +c.low.toFixed(5),
          open: +c.open.toFixed(5),
          close: +c.close.toFixed(5),
          time: c.time,
          impulseStrength: +(impulseUp / bodySize).toFixed(2),
          inZone,
          mitigated: false
        });
      }
    }

    // Bearish OB: bullish candle followed by a strong bearish impulse
    if (c.close > c.open && impulseDown >= bodySize * 2) {
      const priceNow = recent[recent.length - 1].close;
      const inZone = priceNow >= c.low && priceNow <= c.high;
      const mitigated = recent.slice(i + 1).some(n => n.high > c.high);
      if (!mitigated) {
        bear.push({
          type: "bearish",
          high: +c.high.toFixed(5),
          low: +c.low.toFixed(5),
          open: +c.open.toFixed(5),
          close: +c.close.toFixed(5),
          time: c.time,
          impulseStrength: +(impulseDown / bodySize).toFixed(2),
          inZone,
          mitigated: false
        });
      }
    }
  }

  // Return last 3 of each, most recent first
  return {
    bullish: bull.slice(-3).reverse(),
    bearish: bear.slice(-3).reverse(),
    priceInBullishOB: bull.some(ob => ob.inZone),
    priceInBearishOB: bear.some(ob => ob.inZone)
  };
}

// ---- FAIR VALUE GAPS (FVG / Imbalance) ----
// A 3-candle pattern where candle[i-1].high < candle[i+1].low (bullish FVG)
// or candle[i-1].low > candle[i+1].high (bearish FVG).
// The middle candle moves so fast it leaves an unfilled range.
// Price is drawn back to fill these gaps — they act as magnets.
export function fairValueGaps(candles, lookback = 60) {
  if (candles.length < 3) return { bullish: [], bearish: [] };
  const recent = candles.slice(-Math.min(lookback, candles.length));
  const price = recent[recent.length - 1].close;
  const bull = [], bear = [];

  for (let i = 1; i < recent.length - 1; i++) {
    const prev = recent[i - 1];
    const curr = recent[i];
    const next = recent[i + 1];

    // Bullish FVG: gap between prev.high and next.low
    if (next.low > prev.high) {
      const gapHigh = next.low;
      const gapLow = prev.high;
      const gapSize = gapHigh - gapLow;
      // Check if price has already returned to fill it
      const filled = recent.slice(i + 2).some(c => c.low <= gapHigh && c.high >= gapLow);
      const partialFill = recent.slice(i + 2).some(c => c.low <= gapHigh);
      const aboveGap = price > gapHigh;
      if (!filled) {
        bull.push({
          type: "bullish",
          high: +gapHigh.toFixed(5),
          low: +gapLow.toFixed(5),
          midpoint: +((gapHigh + gapLow) / 2).toFixed(5),
          gapSize: +gapSize.toFixed(5),
          time: curr.time,
          filled: false,
          partialFill,
          priceAbove: aboveGap,
          // "pullback into gap" = strong signal to go long
          pullbackSignal: aboveGap && price <= gapHigh * 1.001
        });
      }
    }

    // Bearish FVG: gap between prev.low and next.high
    if (next.high < prev.low) {
      const gapHigh = prev.low;
      const gapLow = next.high;
      const gapSize = gapHigh - gapLow;
      const filled = recent.slice(i + 2).some(c => c.high >= gapLow && c.low <= gapHigh);
      const partialFill = recent.slice(i + 2).some(c => c.high >= gapLow);
      const belowGap = price < gapLow;
      if (!filled) {
        bear.push({
          type: "bearish",
          high: +gapHigh.toFixed(5),
          low: +gapLow.toFixed(5),
          midpoint: +((gapHigh + gapLow) / 2).toFixed(5),
          gapSize: +gapSize.toFixed(5),
          time: curr.time,
          filled: false,
          partialFill,
          priceBelow: belowGap,
          // "pullback into gap" = strong signal to go short
          pullbackSignal: belowGap && price >= gapLow * 0.999
        });
      }
    }
  }

  return {
    bullish: bull.slice(-3).reverse(),
    bearish: bear.slice(-3).reverse(),
    // How many unfilled FVGs exist above/below current price (liquidity magnet count)
    unfilledAbove: bear.filter(g => !g.filled).length,
    unfilledBelow: bull.filter(g => !g.filled).length
  };
}

// ---- LIQUIDITY SWEEPS (Stop Hunts) ----
// The order-flow entry signal: price briefly pierces equal highs/lows (stop cluster)
// then AGGRESSIVELY reverses within 1-3 candles. This is smart money running
// retail stops to fill their own orders, then reversing.
// Sweep UP + reversal = bearish signal (hunted buy-stop longs, now shorts win)
// Sweep DOWN + reversal = bullish signal (hunted sell-stop shorts, now longs win)
export function liquiditySweeps(candles, lookback = 60, recencyBars = 5) {
  if (candles.length < 5) return { sweepUp: null, sweepDown: null, recentSweeps: [] };
  const recent = candles.slice(-Math.min(lookback, candles.length));
  const tol = recent[recent.length - 1].close * 0.0010; // 10bp tolerance for "equal" levels
  const recentSweeps = [];

  // Build equal highs / equal lows from swings
  const { swingHighs, swingLows } = swings(recent);

  // Detect sweep of equal highs (bearish setup follows)
  for (let i = 2; i < recent.length; i++) {
    const c = recent[i];
    // Find any prior equal high that was swept (wick above) but not closed above
    for (const sh of swingHighs) {
      if (sh.idx >= i - 1) continue; // level must be prior
      const swept = c.high > sh.price + tol && c.close < sh.price; // wick above, closed back below
      if (!swept) continue;
      // Reversal confirmation: next 1-2 candles close significantly lower
      const nextCandles = recent.slice(i + 1, i + 3);
      const reversalConfirmed = nextCandles.some(n => n.close < c.close - (c.high - c.close) * 0.5);
      const reversalPending = !reversalConfirmed;
      recentSweeps.push({
        direction: "up",       // sweep direction (price went up to hunt stops)
        signal: "bearish",     // signal direction (now expect down)
        level: +sh.price.toFixed(5),
        sweepHigh: +c.high.toFixed(5),
        sweepLow: +c.low.toFixed(5),
        closeBack: +c.close.toFixed(5),
        time: c.time,
        barsAgo: recent.length - 1 - i,
        reversalConfirmed,
        reversalPending,
        magnitude: +(c.high - sh.price).toFixed(5),
        note: reversalConfirmed
          ? "Equal high swept + reversal confirmed — bearish signal"
          : "Equal high swept — watching for reversal candle"
      });
    }

    // Detect sweep of equal lows (bullish setup follows)
    for (const sl of swingLows) {
      if (sl.idx >= i - 1) continue;
      const swept = c.low < sl.price - tol && c.close > sl.price; // wick below, closed back above
      if (!swept) continue;
      const nextCandles = recent.slice(i + 1, i + 3);
      const reversalConfirmed = nextCandles.some(n => n.close > c.close + (c.close - c.low) * 0.5);
      const reversalPending = !reversalConfirmed;
      recentSweeps.push({
        direction: "down",     // sweep direction
        signal: "bullish",     // signal direction
        level: +sl.price.toFixed(5),
        sweepHigh: +c.high.toFixed(5),
        sweepLow: +c.low.toFixed(5),
        closeBack: +c.close.toFixed(5),
        time: c.time,
        barsAgo: recent.length - 1 - i,
        reversalConfirmed,
        reversalPending,
        magnitude: +(sl.price - c.low).toFixed(5),
        note: reversalConfirmed
          ? "Equal low swept + reversal confirmed — bullish signal"
          : "Equal low swept — watching for reversal candle"
      });
    }
  }

  // Sort by most recent, cap at 5
  recentSweeps.sort((a, b) => (b.time > a.time ? 1 : -1));
  const last = recentSweeps[0] || null;

  // "Active" must mean recent, not "anywhere in the lookback window".
  // Previously activeBullishSweep/activeBearishSweep searched the FULL
  // lookback (up to 60 candles back) despite the comment below already
  // claiming "within last 5 candles" — in a sustained trend this meant
  // confirmation was satisfied almost permanently, so it never actually
  // filtered anything beyond what htfBias already implied. Enforce a
  // real recency window: only a sweep confirmed within the last 5 bars
  // of this slice counts as "active".
  const RECENCY_BARS = recencyBars;
  const recentByIdx = recentSweeps.filter(s => s.barsAgo == null || s.barsAgo <= RECENCY_BARS);

  return {
    recentSweeps: recentSweeps.slice(0, 5),
    latestSweep: last,
    // Most actionable: confirmed sweep within last 5 candles
    activeBullishSweep: recentByIdx.find(s => s.signal === "bullish" && s.reversalConfirmed) || null,
    activeBearishSweep: recentByIdx.find(s => s.signal === "bearish" && s.reversalConfirmed) || null,
    pendingBullishSweep: recentByIdx.find(s => s.signal === "bullish" && s.reversalPending) || null,
    pendingBearishSweep: recentByIdx.find(s => s.signal === "bearish" && s.reversalPending) || null,
  };
}

// ---- HTF TOP-DOWN BIAS ----
// Strict institutional rule: higher timeframe must CONFIRM the trade direction
// before lower timeframe entry is valid. Returns a top-down verdict.
// daily → 4H → 1H → 15min (entry). Each layer must agree with the one above.
export function htfTopDown(tfResults) {
  // tfResults: { daily, h4, h1, m15, m5 } — each has a .trend from structure()
  const order = ["daily", "h4", "h1", "m15", "m5"];
  const biasMap = {};

  for (const key of order) {
    const tf = tfResults[key];
    if (!tf || tf.error) { biasMap[key] = "unknown"; continue; }
    const t = tf.structure?.trend || "";
    biasMap[key] = t.startsWith("uptrend") ? "bullish"
      : t.startsWith("downtrend") ? "bearish"
      : "ranging";
  }

  // Top-down drill-down: does each lower TF agree with the TF above it?
  const layers = order.filter(k => biasMap[k] !== "unknown");
  let aligned = true;
  let firstConflict = null;
  const drill = [];

  for (let i = 0; i < layers.length; i++) {
    const key = layers[i];
    const bias = biasMap[key];
    const parentBias = i > 0 ? biasMap[layers[i - 1]] : bias;
    const agree = bias === parentBias || bias === "ranging" || parentBias === "ranging";
    if (!agree && !firstConflict) { firstConflict = key; aligned = false; }
    drill.push({ tf: key, bias, agree: i === 0 ? true : agree });
  }

  // Valid entry: what daily bias says the direction is, 4H must agree
  const dailyBias = biasMap["daily"] || "unknown";
  const h4Bias = biasMap["h4"] || "unknown";
  const entryDirection = dailyBias !== "unknown" && h4Bias !== "unknown"
    ? (dailyBias === h4Bias ? dailyBias : "conflicted")
    : dailyBias !== "unknown" ? dailyBias : "unknown";

  return {
    biasMap,
    drill,
    aligned,
    firstConflict,
    entryDirection,
    // The institutional rule is a VETO, not a confirmation requirement: a long is
    // invalid only if something actively opposes it (daily bearish, or daily ranging
    // with H4 actively bearish). It is NOT required that daily or H4 actively confirm
    // bullish — "ranging"/"unknown" on both is an absence of opinion, not a conflict,
    // and must pass through rather than block. This matches the same principle already
    // used for H4 relative to daily (ranging/unknown never vetoes), just applied
    // consistently when daily itself is the one that's ranging/unknown.
    longValid: dailyBias !== "bearish" && h4Bias !== "bearish",
    shortValid: dailyBias !== "bullish" && h4Bias !== "bullish",
    note: aligned
      ? `All timeframes aligned ${entryDirection} — top-down confirmed`
      : `Conflict at ${firstConflict} — ${firstConflict} disagrees with parent. Wait for resolution.`
  };
}

// ============================================================
// ADVANCED ORDER-FLOW CONCEPTS — KIH Pro7 Upgrade (June 2026)
// Killzones · MSS · Breaker Blocks · IFVG · OTE · NDOG/NWOG
// Power of Three (AMD) · SMT Divergence · Draw on Liquidity
// ============================================================

// ---- TRADING SESSION WINDOWS ----
// London: 02:00–05:00 NY time (high probability reversals/continuations)
// NY AM: 08:30–11:00 NY time (silver bullet 09:30-11:00 subset)
// NY PM: 13:30–16:00 NY time (London close / NY afternoon)
// Asian: 20:00–00:00 NY time (range-forming, liquidity sweep setup)
export function killzoneNow() {
  const now = new Date();
  // Convert to NY time
  const nyStr = now.toLocaleString("en-US", { timeZone: "America/New_York", hour: "2-digit", minute: "2-digit", hour12: false });
  const [h, m] = nyStr.split(":").map(Number);
  const totalMin = h * 60 + m;

  const zones = [
    { name: "London Killzone",     start: 2*60,   end: 5*60,   priority: "HIGH",   note: "Major reversals, London open liquidity sweeps" },
    { name: "NY AM Killzone",      start: 8*60+30, end: 11*60,  priority: "HIGH",   note: "Most powerful session — Silver Bullet window 09:30-11:00" },
    { name: "Silver Bullet",       start: 9*60+30, end: 11*60,  priority: "HIGHEST", note: "Silver Bullet: FVG entry after liquidity sweep in this window" },
    { name: "NY Lunch",            start: 11*60,  end: 13*60+30, priority: "AVOID", note: "Chop zone — algorithms off, no clean setups" },
    { name: "NY PM Killzone",      start: 13*60+30, end: 16*60, priority: "MEDIUM", note: "London close liquidity, afternoon continuation" },
    { name: "Asian Killzone",      start: 20*60,  end: 24*60,  priority: "LOW",    note: "Range-forming session — sets up London sweep targets" },
  ];

  const active = zones.filter(z => totalMin >= z.start && totalMin < z.end);
  // Find next zone
  let next = zones.find(z => z.start > totalMin) || zones[0];

  return {
    activeZones: active,
    inKillzone: active.length > 0,
    inSilverBullet: active.some(z => z.name === "Silver Bullet"),
    shouldAvoid: active.some(z => z.priority === "AVOID"),
    currentNYTime: `${String(h).padStart(2,"0")}:${String(m).padStart(2,"0")}`,
    nextZone: next,
    tradingRecommendation: active.some(z => z.priority === "HIGHEST") ? "SILVER BULLET WINDOW — max focus"
      : active.some(z => z.priority === "HIGH") ? "KILLZONE ACTIVE — watch for setups"
      : active.some(z => z.priority === "AVOID") ? "NY LUNCH — stand aside, wait for 13:30"
      : active.some(z => z.priority === "MEDIUM") ? "PM session — valid setups possible"
      : "Outside primary killzones — lower probability"
  };
}

// ---- MARKET STRUCTURE SHIFT (MSS) ----
// True market structure shift (MSS): after a liquidity sweep of a swing point, price displaces
// strongly in the opposite direction AND closes above/below the previous
// swing. This is the CHoCH (Change of Character) — signals a true reversal.
// Different from BOS (Break of Structure) which confirms continuation.
export function marketStructureShift(candles, lookback = 80, recencyBars = 5) {
  if (candles.length < 20) return { mss: null, choch: null };
  const recent = candles.slice(-Math.min(lookback, candles.length));
  const price = recent[recent.length - 1].close;
  const { swingHighs, swingLows } = swings(recent);

  let bullishMSS = null, bearishMSS = null;

  // Bullish MSS: sweep of a swing LOW (SSL raid) then close ABOVE the prior swing HIGH
  // This flips structure from bearish to bullish
  if (swingLows.length >= 2 && swingHighs.length >= 1) {
    const lastLow = swingLows[swingLows.length - 1];
    const prevLow = swingLows[swingLows.length - 2];
    const lastHigh = swingHighs[swingHighs.length - 1];

    // Check if recent candles swept below lastLow (the SSL raid) then recovered
    const afterLow = recent.slice(lastLow.idx + 1);
    const sweptBelow = afterLow.some(c => c.low < lastLow.price);
    const closedAboveSwingHigh = afterLow.some(c => c.close > lastHigh.price);

    if (sweptBelow && closedAboveSwingHigh) {
      const displacement = afterLow.filter(c => c.close > lastHigh.price);
      const firstDisplacement = displacement[0];
      const dispIdx = firstDisplacement ? recent.indexOf(firstDisplacement) : -1;
      bullishMSS = {
        type: "Bullish MSS (CHoCH)",
        sweptLevel: +lastLow.price.toFixed(5),
        brokenLevel: +lastHigh.price.toFixed(5),
        confirmed: displacement.length > 0,
        barsAgo: dispIdx >= 0 ? (recent.length - 1 - dispIdx) : null,
        displacement: displacement.length,
        note: "SSL raided then price closed above prior swing high — structure flipped bullish",
        entryNote: "Wait for FVG or OB retest on lower TF after this MSS",
        priceNow: +price.toFixed(5)
      };
    }
  }

  // Bearish MSS: sweep of a swing HIGH (BSL raid) then close BELOW the prior swing LOW
  if (swingHighs.length >= 2 && swingLows.length >= 1) {
    const lastHigh = swingHighs[swingHighs.length - 1];
    const lastLow = swingLows[swingLows.length - 1];

    const afterHigh = recent.slice(lastHigh.idx + 1);
    const sweptAbove = afterHigh.some(c => c.high > lastHigh.price);
    const closedBelowSwingLow = afterHigh.some(c => c.close < lastLow.price);

    if (sweptAbove && closedBelowSwingLow) {
      const displacement = afterHigh.filter(c => c.close < lastLow.price);
      const firstDisplacement = displacement[0];
      const dispIdx = firstDisplacement ? recent.indexOf(firstDisplacement) : -1;
      bearishMSS = {
        type: "Bearish MSS (CHoCH)",
        sweptLevel: +lastHigh.price.toFixed(5),
        brokenLevel: +lastLow.price.toFixed(5),
        confirmed: displacement.length > 0,
        barsAgo: dispIdx >= 0 ? (recent.length - 1 - dispIdx) : null,
        displacement: displacement.length,
        note: "BSL raided then price closed below prior swing low — structure flipped bearish",
        entryNote: "Wait for FVG or OB retest on lower TF after this MSS",
        priceNow: +price.toFixed(5)
      };
    }
  }

  const recent3 = candles.slice(-3);
  // CHoCH should mean "the shift just happened", not "a shift happened
  // at some point in the last lookback bars and never got invalidated".
  // Without a recency check, choch stays pinned to whichever direction
  // the trend has been in for the whole lookback window — which is
  // nearly always true during any sustained trend, so it ends up just
  // re-stating htfBias instead of independently confirming a live
  // reversal. Same staleness bug as liquiditySweeps' activeBullishSweep.
  const RECENCY_BARS = recencyBars;
  const bearishRecent = bearishMSS?.confirmed && (bearishMSS.barsAgo == null || bearishMSS.barsAgo <= RECENCY_BARS);
  const bullishRecent = bullishMSS?.confirmed && (bullishMSS.barsAgo == null || bullishMSS.barsAgo <= RECENCY_BARS);
  return {
    bullishMSS,
    bearishMSS,
    hasMSS: !!(bullishMSS || bearishMSS),
    // CHoCH = the moment of the shift (most recent one wins), recency-gated
    choch: bearishRecent ? "bearish" : bullishRecent ? "bullish" : null
  };
}

// ---- BREAKER BLOCKS ----
// A failed order block that has been violated becomes a Breaker Block.
// Bullish Breaker: a bearish OB that price closed BELOW (breaking it), 
//   then price comes back up — the old OB's HIGH becomes resistance turned support.
// Bearish Breaker: a bullish OB that price closed ABOVE, then returns — old OB low
//   becomes support turned resistance.
// Breakers are HIGH-probability re-entry zones after a structure break.
export function breakerBlocks(candles, lookback = 80) {
  if (candles.length < 15) return { bullish: [], bearish: [] };
  const recent = candles.slice(-Math.min(lookback, candles.length));
  const price = recent[recent.length - 1].close;
  const bull = [], bear = [];

  // Find OBs that have been violated (mitigated through) — they become Breakers
  for (let i = 2; i < recent.length - 3; i++) {
    const c = recent[i];
    const bodySize = Math.abs(c.close - c.open);
    if (bodySize === 0) continue;

    const nextCandles = recent.slice(i + 1, i + 5);
    if (!nextCandles.length) continue;

    // Was this a bearish OB (bullish candle before a bearish impulse)?
    const impulseDown = nextCandles.filter(n => n.close < n.open)
      .reduce((max, n) => Math.max(max, n.high - n.low), 0);
    if (c.close > c.open && impulseDown >= bodySize * 2) {
      // This was a bearish OB. Did price later close ABOVE it? → becomes Bullish Breaker
      const laterCandles = recent.slice(i + 1);
      const violated = laterCandles.some(n => n.close > c.high);
      if (violated) {
        // Bullish Breaker: old bearish OB high is now support
        const priceBelowBreaker = price < c.high;
        const inRetestZone = price >= c.low && price <= c.high;
        bull.push({
          type: "Bullish Breaker",
          high: +c.high.toFixed(5),
          low: +c.low.toFixed(5),
          time: c.time,
          inRetestZone,
          note: "Failed bearish OB — now acts as support. Long on retest of this zone.",
          quality: impulseDown / bodySize >= 3 ? "HIGH" : "MEDIUM"
        });
      }
    }

    // Was this a bullish OB (bearish candle before a bullish impulse)?
    const impulseUp = nextCandles.filter(n => n.close > n.open)
      .reduce((max, n) => Math.max(max, n.high - n.low), 0);
    if (c.close < c.open && impulseUp >= bodySize * 2) {
      // Did price later close BELOW it? → becomes Bearish Breaker
      const laterCandles = recent.slice(i + 1);
      const violated = laterCandles.some(n => n.close < c.low);
      if (violated) {
        const inRetestZone = price >= c.low && price <= c.high;
        bear.push({
          type: "Bearish Breaker",
          high: +c.high.toFixed(5),
          low: +c.low.toFixed(5),
          time: c.time,
          inRetestZone,
          note: "Failed bullish OB — now acts as resistance. Short on retest of this zone.",
          quality: impulseUp / bodySize >= 3 ? "HIGH" : "MEDIUM"
        });
      }
    }
  }

  return {
    bullish: bull.slice(-3).reverse(),
    bearish: bear.slice(-3).reverse(),
    priceInBullishBreaker: bull.some(b => b.inRetestZone),
    priceInBearishBreaker: bear.some(b => b.inRetestZone)
  };
}

// ---- INVERSION FAIR VALUE GAP (IFVG) ----
// When price passes through a FVG from the other side, it inverts.
// A bullish FVG that price trades DOWN through becomes a bearish IFVG (resistance).
// A bearish FVG that price trades UP through becomes a bullish IFVG (support).
// IFVGs are extremely precise re-entry zones — institutions use them as
// "the flip" — old inefficiency becomes new point of interest.
export function inversionFVG(candles, lookback = 80) {
  if (candles.length < 5) return { bullishIFVG: [], bearishIFVG: [] };
  const recent = candles.slice(-Math.min(lookback, candles.length));
  const price = recent[recent.length - 1].close;
  const bullIFVG = [], bearIFVG = [];

  // Find all FVGs, then check if they've been violated (price traded through)
  for (let i = 1; i < recent.length - 1; i++) {
    const prev = recent[i - 1], curr = recent[i], next = recent[i + 1];

    // Original bullish FVG (gap up)
    if (next.low > prev.high) {
      const gapHigh = next.low, gapLow = prev.high;
      // Check if price later traded BELOW this gap (inverting it)
      const afterFVG = recent.slice(i + 2);
      const invertedDown = afterFVG.some(c => c.close < gapLow);
      if (invertedDown) {
        // Now it's a bearish IFVG — resistance zone
        const inZone = price >= gapLow && price <= gapHigh;
        bearIFVG.push({
          type: "Bearish IFVG (inverted bullish FVG)",
          high: +gapHigh.toFixed(5),
          low: +gapLow.toFixed(5),
          midpoint: +((gapHigh + gapLow) / 2).toFixed(5),
          time: curr.time,
          inZone,
          note: "Former bullish FVG now acts as resistance — short on retest",
          priceAbove: price > gapHigh
        });
      }
    }

    // Original bearish FVG (gap down)
    if (next.high < prev.low) {
      const gapHigh = prev.low, gapLow = next.high;
      // Check if price later traded ABOVE this gap (inverting it)
      const afterFVG = recent.slice(i + 2);
      const invertedUp = afterFVG.some(c => c.close > gapHigh);
      if (invertedUp) {
        // Now it's a bullish IFVG — support zone
        const inZone = price >= gapLow && price <= gapHigh;
        bullIFVG.push({
          type: "Bullish IFVG (inverted bearish FVG)",
          high: +gapHigh.toFixed(5),
          low: +gapLow.toFixed(5),
          midpoint: +((gapHigh + gapLow) / 2).toFixed(5),
          time: curr.time,
          inZone,
          note: "Former bearish FVG now acts as support — long on retest",
          priceBelow: price < gapLow
        });
      }
    }
  }

  return {
    bullishIFVG: bullIFVG.slice(-2).reverse(),
    bearishIFVG: bearIFVG.slice(-2).reverse(),
    priceInBullishIFVG: bullIFVG.some(f => f.inZone),
    priceInBearishIFVG: bearIFVG.some(f => f.inZone)
  };
}

// ---- OPTIMAL TRADE ENTRY (OTE) — FIBONACCI RETRACEMENT ----
// The OTE model uses specific Fibonacci retracement levels to identify
// the optimal entry zone after a swing leg:
//   0.62 (62%) — the start of the OTE zone
//   0.705 (70.5%) — the "golden pocket" entry
//   0.79 (79%) — the end of the OTE zone
// Price in OTE zone = institutional re-accumulation after a valid swing.
// Only valid when HTF bias + MSS confirms the direction.
export function oteZone(candles, direction = "auto") {
  if (candles.length < 10) return { ote: null };
  const recent = candles.slice(-60);
  const { swingHighs, swingLows } = swings(recent);
  const price = recent[recent.length - 1].close;

  if (direction === "auto" || direction === "Long") {
    // Bullish OTE: find the most recent significant swing leg (down then up intent)
    if (swingHighs.length >= 1 && swingLows.length >= 1) {
      const high = swingHighs[swingHighs.length - 1];
      const low = swingLows.find(l => l.idx < high.idx);
      if (low) {
        const range = high.price - low.price;
        const ote62 = high.price - range * 0.62;
        const ote705 = high.price - range * 0.705;
        const ote79 = high.price - range * 0.79;
        const inOTE = price >= ote79 && price <= ote62;
        const atGolden = price >= ote79 && price <= ote705;

        if (direction === "Long" || inOTE) {
          return {
            direction: "Long",
            swingHigh: +high.price.toFixed(5),
            swingLow: +low.price.toFixed(5),
            ote62: +ote62.toFixed(5),
            ote705: +ote705.toFixed(5),   // golden pocket
            ote79: +ote79.toFixed(5),
            currentPrice: +price.toFixed(5),
            inOTE,
            atGoldenPocket: atGolden,
            quality: atGolden ? "OPTIMAL — Golden Pocket" : inOTE ? "GOOD — OTE zone" : "OUTSIDE OTE",
            note: "Long OTE: price retracing 62-79% of bullish leg. 70.5% = golden pocket."
          };
        }
      }
    }
  }

  if (direction === "auto" || direction === "Short") {
    if (swingHighs.length >= 1 && swingLows.length >= 1) {
      const low = swingLows[swingLows.length - 1];
      const high = swingHighs.find(h => h.idx < low.idx);
      if (high) {
        const range = high.price - low.price;
        const ote62 = low.price + range * 0.62;
        const ote705 = low.price + range * 0.705;
        const ote79 = low.price + range * 0.79;
        const inOTE = price >= ote62 && price <= ote79;
        const atGolden = price >= ote705 && price <= ote79;

        return {
          direction: "Short",
          swingHigh: +high.price.toFixed(5),
          swingLow: +low.price.toFixed(5),
          ote62: +ote62.toFixed(5),
          ote705: +ote705.toFixed(5),
          ote79: +ote79.toFixed(5),
          currentPrice: +price.toFixed(5),
          inOTE,
          atGoldenPocket: atGolden,
          quality: atGolden ? "OPTIMAL — Golden Pocket" : inOTE ? "GOOD — OTE zone" : "OUTSIDE OTE",
          note: "Short OTE: price retracing 62-79% of bearish leg. 70.5% = golden pocket."
        };
      }
    }
  }

  return { ote: null, note: "Insufficient swing data for OTE calculation" };
}

// ---- NEW DAY / WEEK OPENING GAP (NDOG / NWOG) ----
// When price gaps from the prior day or week close, that gap is a magnet.
// NDOG: gap between Friday close and Monday open (weekly gap)
// NDOG: gap between yesterday's close and today's open
// Price tends to fill these gaps — they represent "unfinished business."
export function openingGaps(candles) {
  if (candles.length < 5) return { ndog: null, nwog: null };
  const price = candles[candles.length - 1].close;

  // Find day boundaries by date changes in timestamps
  const days = [];
  let lastDate = null;
  let dayClose = null;

  for (const c of candles) {
    const date = (c.time || "").slice(0, 10);
    if (date && date !== lastDate) {
      if (lastDate && dayClose !== null) {
        days.push({ date: lastDate, close: dayClose, open: c.open });
      }
      lastDate = date;
    }
    dayClose = c.close;
  }

  let ndog = null, nwog = null;

  // NDOG: gap between the last day's close and current day's open
  if (days.length >= 1) {
    const prev = days[days.length - 1];
    const gapSize = Math.abs(prev.open - prev.close);
    const pct = prev.close > 0 ? (gapSize / prev.close) * 100 : 0;
    if (pct > 0.01) {  // only meaningful gaps (>0.01%)
      const filled = price >= Math.min(prev.close, prev.open) && price <= Math.max(prev.close, prev.open);
      ndog = {
        type: "NDOG",
        prevClose: +prev.close.toFixed(5),
        dayOpen: +prev.open.toFixed(5),
        gapSize: +gapSize.toFixed(5),
        gapPct: +pct.toFixed(3),
        direction: prev.open > prev.close ? "gap up" : "gap down",
        filled,
        priceToFill: prev.open > prev.close ? +prev.close.toFixed(5) : +prev.open.toFixed(5),
        note: filled ? "NDOG already filled" : `NDOG target: ${(prev.open > prev.close ? prev.close : prev.open).toFixed(5)} — magnetic level`
      };
    }
  }

  // NWOG: look for a larger gap (weekend gap — Friday close to Monday open)
  if (days.length >= 2) {
    for (let i = days.length - 1; i >= Math.max(0, days.length - 5); i--) {
      const d = days[i];
      // A weekend gap would show as a large % gap
      const gapSize = Math.abs(d.open - d.close);
      const pct = d.close > 0 ? (gapSize / d.close) * 100 : 0;
      if (pct > 0.05) {  // weekend gaps tend to be larger
        const filled = price >= Math.min(d.close, d.open) && price <= Math.max(d.close, d.open);
        nwog = {
          type: "NWOG",
          prevClose: +d.close.toFixed(5),
          weekOpen: +d.open.toFixed(5),
          gapSize: +gapSize.toFixed(5),
          gapPct: +pct.toFixed(3),
          direction: d.open > d.close ? "gap up" : "gap down",
          filled,
          note: filled ? "NWOG already filled" : `NWOG unfilled — high-priority target at ${(d.open > d.close ? d.close : d.open).toFixed(5)}`
        };
        break;
      }
    }
  }

  return { ndog, nwog, hasUnfilledGap: (ndog && !ndog.filled) || (nwog && !nwog.filled) };
}

// ---- POWER OF THREE (AMD — Accumulation, Manipulation, Distribution) ----
// The order-flow framework for how algorithms engineer daily/weekly candles:
//   1. ACCUMULATION: price coils at Open / prior session levels
//   2. MANIPULATION: price sweeps liquidity (the "judas swing" — fake move)
//   3. DISTRIBUTION: true directional move begins
// We detect which phase is most likely based on session time + price position.
export function powerOfThree(candles) {
  if (candles.length < 10) return { phase: "unknown" };
  const kz = killzoneNow();
  const price = candles[candles.length - 1].close;
  const today = candles.slice(-20);  // approximate intraday

  if (!today.length) return { phase: "unknown" };
  const dayOpen = today[0].open;
  const dayHigh = Math.max(...today.map(c => c.high));
  const dayLow = Math.min(...today.map(c => c.low));
  const range = dayHigh - dayLow;

  // Detect AMD phase by session context
  let phase = "unknown";
  let note = "";

  const nyH = parseInt(kz.currentNYTime.split(":")[0]);

  if (nyH < 2 || (nyH >= 20)) {
    phase = "Accumulation";
    note = "Asian session: algorithms accumulating. Watch for overnight range boundaries.";
  } else if (nyH >= 2 && nyH < 8) {
    // London open — often the manipulation / judas swing
    const priceAboveOpen = price > dayOpen;
    const distFromOpen = Math.abs(price - dayOpen) / (range || 1);
    phase = distFromOpen > 0.3 ? "Manipulation (Judas Swing)" : "Accumulation → Manipulation";
    note = priceAboveOpen
      ? "London sweep UP of Asian highs (BSL raid) — watch for reversal SHORT into NY"
      : "London sweep DOWN of Asian lows (SSL raid) — watch for reversal LONG into NY";
  } else if (nyH >= 8 && nyH < 13) {
    phase = "Distribution";
    note = "NY AM session: true directional move. Trade WITH the displacement after London manipulation.";
  } else if (nyH >= 13 && nyH < 16) {
    phase = "Distribution continuation / Rebalance";
    note = "NY PM: continuation or FVG rebalance. Reduce size, target remaining liquidity.";
  } else {
    phase = "End of Distribution / Accumulation begins";
    note = "Market settling into next day's accumulation range.";
  }

  return {
    phase,
    note,
    dayOpen: +dayOpen.toFixed(5),
    dayHigh: +dayHigh.toFixed(5),
    dayLow: +dayLow.toFixed(5),
    currentNYTime: kz.currentNYTime,
    priceVsOpen: price > dayOpen ? "above" : price < dayOpen ? "below" : "at",
    judgement: `AMD Phase: ${phase}`,
  };
}

// ---- DRAW ON LIQUIDITY (DOL) ----
// Where is price being drawn to? Order-flow theory: price always seeks liquidity.
// Primary DOL candidates (in priority order):
//   1. Equal Highs/Lows (EQH/EQL) — clustered stop pools
//   2. Previous Week/Day High or Low (PWH/PWL, PDH/PDL)
//   3. Round numbers / psychological levels
//   4. Unfilled FVGs (internal range liquidity)
export function drawOnLiquidity(candles) {
  if (candles.length < 20) return { targets: [] };
  const price = candles[candles.length - 1].close;
  const liq = liquidity(candles);
  const fvgs = fairValueGaps(candles);
  const targets = [];

  // Equal highs/lows — highest probability DOL
  for (const eqH of (liq.equalHighs || [])) {
    targets.push({
      type: "Equal Highs (BSL)",
      level: eqH,
      distance: eqH - price,
      direction: eqH > price ? "above" : "below",
      priority: "HIGH",
      note: "Clustered buy stops above EQH — institutions will raid this"
    });
  }
  for (const eqL of (liq.equalLows || [])) {
    targets.push({
      type: "Equal Lows (SSL)",
      level: eqL,
      distance: price - eqL,
      direction: eqL < price ? "below" : "above",
      priority: "HIGH",
      note: "Clustered sell stops below EQL — institutions will raid this"
    });
  }

  // Recent high/low as DOL (PDH/PDL proxy)
  targets.push({
    type: "Recent High (BSL pool)",
    level: liq.recentHigh,
    distance: liq.recentHigh - price,
    direction: "above",
    priority: "MEDIUM",
    note: "Prior session high — natural BSL target"
  });
  targets.push({
    type: "Recent Low (SSL pool)",
    level: liq.recentLow,
    distance: price - liq.recentLow,
    direction: "below",
    priority: "MEDIUM",
    note: "Prior session low — natural SSL target"
  });

  // Unfilled FVGs as internal DOL
  for (const fg of (fvgs.bullish || []).slice(0, 2)) {
    targets.push({
      type: "Unfilled Bullish FVG (IRL)",
      level: fg.midpoint,
      distance: price - fg.midpoint,
      direction: "below",
      priority: "MEDIUM",
      note: `FVG ${fg.low}–${fg.high}: internal range liquidity magnet below price`
    });
  }
  for (const fg of (fvgs.bearish || []).slice(0, 2)) {
    targets.push({
      type: "Unfilled Bearish FVG (IRL)",
      level: fg.midpoint,
      distance: fg.midpoint - price,
      direction: "above",
      priority: "MEDIUM",
      note: `FVG ${fg.low}–${fg.high}: internal range liquidity magnet above price`
    });
  }

  // Sort: closest targets first (these are the nearest draws)
  targets.sort((a, b) => Math.abs(a.distance) - Math.abs(b.distance));

  const nearestAbove = targets.filter(t => t.direction === "above")[0] || null;
  const nearestBelow = targets.filter(t => t.direction === "below")[0] || null;

  return {
    targets: targets.slice(0, 6),
    nearestAbove,
    nearestBelow,
    primaryDOL: nearestAbove && nearestBelow
      ? (Math.abs(nearestAbove.distance) < Math.abs(nearestBelow.distance) ? nearestAbove : nearestBelow)
      : nearestAbove || nearestBelow
  };
}

// ---- SMT DIVERGENCE (Smart Money Tool) ----
// Correlated-pair (intermarket) divergence: compare two correlated assets. When one makes a NEW HIGH but
// the correlated asset FAILS to make a new high (diverges), it signals
// weakness. Smart money has already distributed into the first asset's high.
// Example: EUR/USD makes new high but GBP/USD doesn't → EUR/USD likely to reverse.
// Pairs to watch: EUR/USD vs GBP/USD | Gold vs Silver | ES vs NQ
export function smtDivergence(candles1, candles2, asset1Label = "Asset1", asset2Label = "Asset2") {
  if (!candles1 || !candles2 || candles1.length < 10 || candles2.length < 10) {
    return { divergence: null, note: "Insufficient data for SMT comparison" };
  }

  const len = Math.min(candles1.length, candles2.length, 30);
  const c1 = candles1.slice(-len);
  const c2 = candles2.slice(-len);

  const high1 = Math.max(...c1.slice(-5).map(c => c.high));
  const high2 = Math.max(...c2.slice(-5).map(c => c.high));
  const priorHigh1 = Math.max(...c1.slice(0, -5).map(c => c.high));
  const priorHigh2 = Math.max(...c2.slice(0, -5).map(c => c.high));
  const low1 = Math.min(...c1.slice(-5).map(c => c.low));
  const low2 = Math.min(...c2.slice(-5).map(c => c.low));
  const priorLow1 = Math.min(...c1.slice(0, -5).map(c => c.low));
  const priorLow2 = Math.min(...c2.slice(0, -5).map(c => c.low));

  // Bearish SMT: Asset1 makes new high, Asset2 fails
  if (high1 > priorHigh1 && high2 <= priorHigh2) {
    return {
      divergence: "bearish",
      leadingAsset: asset1Label,
      failingAsset: asset2Label,
      note: `Bearish SMT: ${asset1Label} made new high but ${asset2Label} failed → ${asset1Label} likely to reverse lower`,
      strength: ((high1 - priorHigh1) / priorHigh1 * 100).toFixed(3) + "% new high vs 0% from " + asset2Label
    };
  }
  // Bullish SMT: Asset1 makes new low, Asset2 fails (doesn't go as low)
  if (low1 < priorLow1 && low2 >= priorLow2) {
    return {
      divergence: "bullish",
      leadingAsset: asset1Label,
      failingAsset: asset2Label,
      note: `Bullish SMT: ${asset1Label} made new low but ${asset2Label} failed → ${asset1Label} likely to reverse higher`,
      strength: ((priorLow1 - low1) / priorLow1 * 100).toFixed(3) + "% new low vs 0% from " + asset2Label
    };
  }

  return { divergence: null, note: "No SMT divergence detected in recent swing" };
}

// ============================================================
// KIH Pro7 V4.3 — ORDER-FLOW DEPTH UPGRADE
// CBDR · Silver Bullet Precision Model · Power of Three Full Framework
// ============================================================

// ---- CENTRAL BANK DEALERS RANGE (CBDR) ----
// CBDR: the 2:00 PM – 5:00 PM NY range set by central bank dealers
// before the London open. This range establishes the "dealing range" for
// the following session. A breakout of the CBDR high/low is where
// institutional order flow begins the directional bias for the next day.
//
// How to use:
//   - CBDR HIGH break → bullish for London/NY sessions
//   - CBDR LOW break → bearish for London/NY sessions
//   - Price inside CBDR → accumulation / no bias
//   - Expansions: 0.5×, 1×, 2× ATR projections above/below CBDR
//
// Requires intraday candles (1h recommended) spanning the 14:00–17:00 NY window.
export function cbdr(candles) {
  if (!candles || candles.length < 5) return { cbdrHigh: null, cbdrLow: null, note: "Insufficient candles for CBDR" };

  // Find candles in the 14:00–17:00 NY window (requires datetime strings)
  // We look back through the candles for the most recent 14:00–17:00 block
  const cbdrCandles = [];
  let foundWindow = false;

  // Walk backwards to find the most recent complete CBDR window
  for (let i = candles.length - 1; i >= 0 && !foundWindow; i--) {
    const c = candles[i];
    if (!c.time) continue;
    // Extract hour from time string (format: "YYYY-MM-DD HH:MM:SS" or similar)
    const parts = c.time.split(" ");
    if (parts.length < 2) continue;
    const timePart = parts[1];
    const h = parseInt(timePart.split(":")[0]);
    // 14:00–16:59 NY = typical dealer window
    if (h >= 14 && h < 17) {
      cbdrCandles.unshift(c);
    } else if (cbdrCandles.length > 0 && h >= 17) {
      // We've collected CBDR candles and moved past 17:00 — window complete
      foundWindow = true;
    }
  }

  // Fallback: if we can't isolate the window (e.g. daily bars), use the
  // last 3 candles as a proxy dealing range so CBDR is always available
  const windowCandles = cbdrCandles.length >= 2 ? cbdrCandles : candles.slice(-4, -1);

  const cbdrHigh = Math.max(...windowCandles.map(c => c.high));
  const cbdrLow  = Math.min(...windowCandles.map(c => c.low));
  const cbdrMid  = (cbdrHigh + cbdrLow) / 2;
  const cbdrRange = cbdrHigh - cbdrLow;
  const price = candles[candles.length - 1].close;

  // ATR-based expansion projections (where price is drawn after CBDR break)
  const atrVal = atr(candles) || cbdrRange;
  const expansions = {
    halfATR:  { above: +(cbdrHigh + atrVal * 0.5).toFixed(5), below: +(cbdrLow - atrVal * 0.5).toFixed(5) },
    oneATR:   { above: +(cbdrHigh + atrVal).toFixed(5),        below: +(cbdrLow - atrVal).toFixed(5) },
    twoATR:   { above: +(cbdrHigh + atrVal * 2).toFixed(5),    below: +(cbdrLow - atrVal * 2).toFixed(5) },
  };

  // Current relationship to CBDR
  let bias = "inside";
  let note = "Price inside CBDR — no directional bias established yet. Wait for breakout.";
  if (price > cbdrHigh) {
    bias = "bullish-break";
    note = `Bullish CBDR break — price above dealer range high (${cbdrHigh.toFixed(5)}). Bias Long for session. Next target: 0.5ATR expansion at ${expansions.halfATR.above}.`;
  } else if (price < cbdrLow) {
    bias = "bearish-break";
    note = `Bearish CBDR break — price below dealer range low (${cbdrLow.toFixed(5)}). Bias Short for session. Next target: 0.5ATR expansion at ${expansions.halfATR.below}.`;
  } else if (price > cbdrMid) {
    note = `Price above CBDR midpoint (${cbdrMid.toFixed(5)}) — lean bullish inside range. Watch for high break.`;
  } else {
    note = `Price below CBDR midpoint (${cbdrMid.toFixed(5)}) — lean bearish inside range. Watch for low break.`;
  }

  return {
    cbdrHigh: +cbdrHigh.toFixed(5),
    cbdrLow:  +cbdrLow.toFixed(5),
    cbdrMid:  +cbdrMid.toFixed(5),
    cbdrRange: +cbdrRange.toFixed(5),
    bias,
    expansions,
    windowCandles: windowCandles.length,
    note,
    // Alignment helpers for confluence scoring
    alignedLong:  bias === "bullish-break",
    alignedShort: bias === "bearish-break",
  };
}

// ---- SILVER BULLET PRECISION MODEL ----
// Silver Bullet: a precision intraday model that fires ONLY within the
// 09:30–11:00 NY killzone. The sequence is:
//   1. A LIQUIDITY SWEEP occurs (price raids above a swing high or below a swing low)
//   2. Price DISPLACES in the opposite direction (strong candle away from the swept level)
//   3. Price returns to FILL a FAIR VALUE GAP created during the displacement
//   4. Entry is taken at the 50% of the FVG (equilibrium) on the return
//
// This is the highest-confidence intraday model — it combines:
//   · Session timing (London/NY overlap kills noise)
//   · Liquidity engineering (sweep confirms institutional involvement)
//   · FVG as entry vehicle (imbalance = institutional footprint)
//
// Returns the full Silver Bullet setup if detectable, including:
//   · Whether we're in the window
//   · Whether a sweep occurred
//   · The specific FVG to target for entry
//   · Precise entry, stop, and TP levels
export function silverBulletModel(candles) {
  const kz = killzoneNow();

  // ---- Step 1: Timing gate ----
  const inWindow = kz.inSilverBullet;
  const [nyH, nyM] = kz.currentNYTime.split(":").map(Number);
  const minutesIntoWindow = inWindow ? ((nyH - 9) * 60 + nyM - 30) : null;

  // Even outside the window, we analyze setup quality for forward planning
  const setupPhase = inWindow
    ? (minutesIntoWindow < 20 ? "early-window" : minutesIntoWindow < 60 ? "prime-window" : "late-window")
    : "outside-window";

  if (candles.length < 15) {
    return { inWindow, setupPhase, ready: false, note: "Insufficient candles for Silver Bullet analysis" };
  }

  // ---- Step 2: Find the most recent liquidity sweep ----
  const recent = candles.slice(-20);
  const sweeps = liquiditySweeps(recent);
  const lastSweep = sweeps.recent?.[0] || null;

  // ---- Step 3: Find displacement FVG created AFTER the sweep ----
  const fvgs = fairValueGaps(candles);

  // We want the MOST RECENT unfilled FVG in the direction opposite the sweep
  // (if sweep was above highs → bearish sweep → look for bearish/short FVG to fill)
  let targetFVG = null;
  let direction = null;

  if (lastSweep) {
    const sweepDir = lastSweep.type?.includes("BSL") || lastSweep.type?.includes("High")
      ? "bullish-sweep"  // swept highs → expect bearish reversal
      : "bearish-sweep"; // swept lows → expect bullish reversal

    direction = sweepDir === "bullish-sweep" ? "Short" : "Long";

    // Find the FVG created post-sweep that price hasn't yet filled
    if (direction === "Short") {
      // Look for an unfilled bearish FVG (price gap down = institutional selling)
      targetFVG = (fvgs.bearish || [])
        .filter(f => !f.filled)
        .sort((a, b) => b.high - a.high)[0] || null;
    } else {
      // Look for an unfilled bullish FVG (price gap up = institutional buying)
      targetFVG = (fvgs.bullish || [])
        .filter(f => !f.filled)
        .sort((a, b) => a.low - b.low)[0] || null;
    }
  }

  // ---- Step 4: Build the precision entry ----
  let entry = null, stop = null, tp1 = null, tp2 = null;
  const price = candles[candles.length - 1].close;

  if (targetFVG) {
    entry = targetFVG.midpoint; // entry at 50% of FVG = equilibrium
    const fvgSize = targetFVG.high - targetFVG.low;

    if (direction === "Short") {
      // Short: entry at FVG midpoint (price returning into FVG from below)
      stop = +(targetFVG.high + fvgSize * 0.1).toFixed(5);  // Stop above FVG top + 10% buffer
      tp1  = +(entry - (stop - entry) * 2).toFixed(5);       // 2R target
      tp2  = +(entry - (stop - entry) * 3.5).toFixed(5);     // 3.5R sweep target
    } else {
      // Long: entry at FVG midpoint (price returning into FVG from above)
      stop = +(targetFVG.low - fvgSize * 0.1).toFixed(5);   // Stop below FVG bottom + 10% buffer
      tp1  = +(entry + (entry - stop) * 2).toFixed(5);       // 2R target
      tp2  = +(entry + (entry - stop) * 3.5).toFixed(5);     // 3.5R next liquidity pool
    }
  }

  // ---- Confidence score (0-100) ----
  let confidence = 0;
  let confidenceNotes = [];

  if (inWindow)      { confidence += 30; confidenceNotes.push("In Silver Bullet window (+30)"); }
  if (setupPhase === "prime-window") { confidence += 10; confidenceNotes.push("Prime timing 09:50-10:30 (+10)"); }
  if (lastSweep)     { confidence += 25; confidenceNotes.push(`Liquidity sweep confirmed: ${lastSweep.note || lastSweep.type} (+25)`); }
  if (targetFVG)     { confidence += 25; confidenceNotes.push(`FVG entry target: ${targetFVG.low?.toFixed(5)}–${targetFVG.high?.toFixed(5)} (+25)`); }
  if (direction)     { confidence += 10; confidenceNotes.push(`Direction: ${direction} (+10)`); }

  const ready = inWindow && lastSweep != null && targetFVG != null;

  let note;
  if (ready) {
    note = `✅ Silver Bullet setup active — ${direction} at FVG ${targetFVG?.midpoint?.toFixed(5)} · Confidence ${confidence}/100`;
  } else if (inWindow && lastSweep && !targetFVG) {
    note = "🟡 Sweep detected, watching for displacement FVG to form before entry";
  } else if (inWindow && !lastSweep) {
    note = "🟡 In window, waiting for liquidity sweep (BSL/SSL raid) to trigger model";
  } else {
    note = `⚪ Outside Silver Bullet window (09:30–11:00 NY) — next window starts at 09:30. Setup quality: ${confidence}/100`;
  }

  return {
    inWindow,
    setupPhase,
    minutesIntoWindow,
    ready,
    confidence,
    confidenceNotes,
    direction,
    sweep: lastSweep || null,
    fvg: targetFVG || null,
    entry: entry ? +entry.toFixed(5) : null,
    stop:  stop  ? +stop.toFixed(5)  : null,
    tp1:   tp1   ? +tp1.toFixed(5)   : null,
    tp2:   tp2   ? +tp2.toFixed(5)   : null,
    note,
  };
}

// ---- POWER OF THREE — FULL TRADING FRAMEWORK ----
// Upgrades the existing phase detection into a complete intraday framework
// with actionable trade signals, not just phase labels.
//
// Power of Three (AMD) is a SESSION-LEVEL framework:
//   ACCUMULATION → Asian session / pre-market range
//   MANIPULATION → London open fake move (Judas swing — raids stops)
//   DISTRIBUTION → NY AM session true directional move
//
// This upgrade adds:
//   · Precise entry timing (where to enter the Distribution move)
//   · The "Judas Swing" direction call (which way did the fake move go?)
//   · Optimal entry zone after manipulation reverses
//   · Projected Distribution targets (liquidity above/below)
//   · Framework alignment with Silver Bullet model
export function powerOfThreeFramework(candles) {
  if (candles.length < 15) return { phase: "unknown", actionable: false };

  const kz = killzoneNow();
  const [nyH, nyM] = kz.currentNYTime.split(":").map(Number);
  const totalMin = nyH * 60 + nyM;

  const recent = candles.slice(-30);
  const price = recent[recent.length - 1].close;
  const dayOpen = recent[0].open;

  // Session boundaries (in NY minutes from midnight)
  const ASIAN_START = 20 * 60, ASIAN_END = 0;  // 20:00–00:00
  const LONDON_START = 2 * 60, LONDON_END = 5 * 60;  // 02:00–05:00
  const NY_AM_START = 8 * 60 + 30, NY_AM_END = 11 * 60;  // 08:30–11:00
  const NY_PM_START = 13 * 60 + 30, NY_PM_END = 16 * 60;  // 13:30–16:00

  // ---- ACCUMULATION RANGE (Asian session high/low) ----
  // These levels are the "pool" that London will manipulate
  const asianRange = candles.slice(-80, -40); // approximate prior Asian session
  const accumHigh = asianRange.length ? Math.max(...asianRange.map(c => c.high)) : null;
  const accumLow  = asianRange.length ? Math.min(...asianRange.map(c => c.low))  : null;
  const accumMid  = accumHigh && accumLow ? (accumHigh + accumLow) / 2 : null;

  // ---- MANIPULATION DETECTION (London Judas Swing) ----
  // The Judas swing is a FAKE move that raids stops before the real move begins.
  // If price goes UP through Asian highs in London → real move is likely DOWN (short)
  // If price goes DOWN through Asian lows in London → real move is likely UP (long)
  const londonCandles = candles.slice(-50, -20);
  let judasDirection = null;
  let judasLevel = null;
  let manipulationDetected = false;

  if (accumHigh && accumLow && londonCandles.length > 3) {
    const londonHigh = Math.max(...londonCandles.map(c => c.high));
    const londonLow  = Math.min(...londonCandles.map(c => c.low));
    const londonClose = londonCandles[londonCandles.length - 1].close;

    if (londonHigh > accumHigh && londonClose < accumHigh) {
      // London went above Asian high but CLOSED BACK BELOW it → bearish Judas
      judasDirection = "bearish";
      judasLevel = accumHigh;
      manipulationDetected = true;
    } else if (londonLow < accumLow && londonClose > accumLow) {
      // London went below Asian low but CLOSED BACK ABOVE it → bullish Judas
      judasDirection = "bullish";
      judasLevel = accumLow;
      manipulationDetected = true;
    }
  }

  // ---- DISTRIBUTION PHASE ENTRY TIMING ----
  // After the Judas swing reversal in London, the NY session carries
  // the true directional move. Entry is optimal when:
  //   1. We're in the Silver Bullet window (09:30–11:00 NY)
  //   2. Price returns to an order block or FVG on the NY open retrace
  //   3. The manipulation level (Judas swing level) holds as support/resistance
  const inDistribution = totalMin >= NY_AM_START && totalMin < NY_AM_END;
  const inManipulation = totalMin >= LONDON_START && totalMin < NY_AM_START;
  const inAccumulation = totalMin >= ASIAN_START || totalMin < LONDON_START;

  // AMD trade direction (the REAL move, opposite to Judas swing)
  const tradeDirection = judasDirection === "bearish" ? "Short"
    : judasDirection === "bullish" ? "Long"
    : null;

  // Optimal entry zone: first pullback in NY after London reversal
  const fvgs = fairValueGaps(candles);
  const obs  = orderBlocks(candles);
  let optimalEntry = null;

  if (tradeDirection === "Short") {
    // Short: look for bearish FVG or bearish OB that price pulls back into during NY open
    const nearbyOB = (obs.bearish || [])
      .filter(ob => ob.high > price * 0.998 && ob.low < price * 1.005)
      .sort((a, b) => a.high - b.high)[0];
    const nearbyFVG = (fvgs.bearish || [])
      .filter(f => !f.filled && f.midpoint > price * 0.999)
      .sort((a, b) => a.midpoint - b.midpoint)[0];
    optimalEntry = nearbyFVG?.midpoint || nearbyOB?.midpoint || null;
  } else if (tradeDirection === "Long") {
    const nearbyOB = (obs.bullish || [])
      .filter(ob => ob.low < price * 1.002 && ob.high > price * 0.995)
      .sort((a, b) => b.low - a.low)[0];
    const nearbyFVG = (fvgs.bullish || [])
      .filter(f => !f.filled && f.midpoint < price * 1.001)
      .sort((a, b) => b.midpoint - a.midpoint)[0];
    optimalEntry = nearbyFVG?.midpoint || nearbyOB?.midpoint || null;
  }

  // ---- DISTRIBUTION TARGETS ----
  // Order-flow theory: the Distribution move targets the PRIOR DAY's HIGH/LOW or equal
  // highs/lows (the liquidity pools that were NOT swept during Manipulation)
  const liq = liquidity(candles);
  let primaryTarget = null, extendedTarget = null;

  if (tradeDirection === "Short") {
    primaryTarget  = liq.recentLow || (price * 0.99);
    extendedTarget = accumLow || (price * 0.985);
  } else if (tradeDirection === "Long") {
    primaryTarget  = liq.recentHigh || (price * 1.01);
    extendedTarget = accumHigh || (price * 1.015);
  }

  // ---- Phase label (enhanced) ----
  let phase, phaseNote, actionable;

  if (inAccumulation) {
    phase = "Accumulation";
    phaseNote = accumHigh && accumLow
      ? `Asian range: ${accumLow?.toFixed(5)}–${accumHigh?.toFixed(5)}. These highs/lows are London's sweep targets.`
      : "Asian session building accumulation range. Mark the high and low.";
    actionable = false;
  } else if (inManipulation) {
    phase = manipulationDetected
      ? `Manipulation — ${judasDirection === "bearish" ? "Bearish Judas Swing detected ↑ fake, then ↓ real" : "Bullish Judas Swing detected ↓ fake, then ↑ real"}`
      : "Manipulation (London) — watching for Judas swing";
    phaseNote = manipulationDetected
      ? `Judas swing confirmed at ${judasLevel?.toFixed(5)}. Bias: ${tradeDirection}. Wait for NY AM confirmation at 08:30.`
      : "London open — do NOT trade the initial move. It is likely a stop-raid. Wait and watch.";
    actionable = false;
  } else if (inDistribution) {
    phase = tradeDirection
      ? `Distribution — ${tradeDirection} (real move after ${judasDirection} Judas swing)`
      : "Distribution — NY AM session active (confirm direction)";
    phaseNote = tradeDirection
      ? `Optimal entry: ${optimalEntry?.toFixed(5) || "FVG/OB pullback"}. Target: ${primaryTarget?.toFixed(5)}. Use Silver Bullet model for precision.`
      : "NY AM active. If manipulation phase confirmed Judas swing direction, the opposite is the real move.";
    actionable = tradeDirection != null;
  } else {
    phase = "End of Distribution / New Accumulation";
    phaseNote = "NY PM session winding down. Reduce size. No new AMD setups until next Asian session.";
    actionable = false;
  }

  return {
    phase,
    phaseNote,
    actionable,
    tradeDirection,
    // Accumulation data
    accumulation: {
      high: accumHigh ? +accumHigh.toFixed(5) : null,
      low:  accumLow  ? +accumLow.toFixed(5)  : null,
      mid:  accumMid  ? +accumMid.toFixed(5)  : null,
    },
    // Manipulation data
    manipulation: {
      detected: manipulationDetected,
      judasDirection,
      judasLevel: judasLevel ? +judasLevel.toFixed(5) : null,
      note: manipulationDetected
        ? `${judasDirection === "bearish" ? "↑ Fake bull" : "↓ Fake bear"} stop raid at ${judasLevel?.toFixed(5)} — real move is ${tradeDirection}`
        : "No confirmed Judas swing yet",
    },
    // Distribution entry guidance
    distribution: {
      active: inDistribution,
      optimalEntry: optimalEntry ? +optimalEntry.toFixed(5) : null,
      primaryTarget: primaryTarget ? +primaryTarget.toFixed(5) : null,
      extendedTarget: extendedTarget ? +extendedTarget.toFixed(5) : null,
    },
    currentNYTime: kz.currentNYTime,
    judgement: `AMD Framework: ${phase} · ${tradeDirection ? tradeDirection + " bias" : "No bias yet"}`,
  };
}
