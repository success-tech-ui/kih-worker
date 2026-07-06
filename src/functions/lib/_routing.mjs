// ============================================================
// KIH Symbol Routing — GATESFX TRADLOCKER
// Maps Twelve Data symbols → GatesFX/TradeLocker broker symbols
// Used by execute.mjs and position monitoring
// ============================================================

export const SYMBOL_ROUTING = {
  // ============ FOREX (60+) ============
  // Majors
  "EUR/USD": "EURUSD.R",
  "GBP/USD": "GBPUSD.R",
  "USD/JPY": "USDJPY.R",
  "USD/CHF": "USDCHF.R",
  "AUD/USD": "AUDUSD.R",
  "USD/CAD": "USDCAD.R",
  "NZD/USD": "NZDUSD.R",
  "USD/SGD": "USDSGD.R",

  // Minors
  "EUR/GBP": "EURGBP.R",
  "EUR/JPY": "EURJPY.R",
  "EUR/CAD": "EURCAD.R",
  "EUR/AUD": "EURAUD.R",
  "EUR/CHF": "EURCHF.R",
  "EUR/NZD": "EURNZD.R",
  "EUR/SEK": "EURSEK.R",
  "EUR/NOK": "EURNOK.R",
  "GBP/JPY": "GBPJPY.R",
  "GBP/CAD": "GBPCAD.R",
  "GBP/AUD": "GBPAUD.R",
  "GBP/CHF": "GBPCHF.R",
  "GBP/NZD": "GBPNZD.R",
  "AUD/JPY": "AUDJPY.R",
  "AUD/CAD": "AUDCAD.R",
  "AUD/NZD": "AUDNZD.R",
  "NZD/JPY": "NZDJPY.R",

  // Exotics
  "USD/SEK": "USDSEK.R",
  "USD/NOK": "USDNOK.R",
  "USD/ZAR": "USDZAR.R",
  "USD/BRL": "USDBRL.R",
  "USD/MXN": "USDMXN.R",
  "USD/TRY": "USDTRY.R",
  "USD/INR": "USDINR.R",
  "USD/THB": "USDTHB.R",
  "USD/IDR": "USDIDR.R",
  "USD/MYR": "USDMYR.R",
  "USD/PHP": "USDPHP.R",
  "USD/HKD": "USDHKD.R",
  "USD/CNY": "USDCNY.R",
  "CAD/JPY": "CADJPY.R",
  "CHF/JPY": "CHFJPY.R",

  // ============ METALS (8) ============
  "XAU/USD": "XAUUSD.R",  // Gold
  "XAG/USD": "XAGUSD.R",  // Silver
  "XCU/USD": "XCUUSD.R",  // Copper
  "XPT/USD": "XPTUSD.R",  // Platinum
  "XPD/USD": "XPDUSD.R",  // Palladium
  "XAU/EUR": "XAUEUR.R",
  "XAG/EUR": "XAGEUR.R",
  "XCU/EUR": "XCUEUR.R",

  // ============ ENERGIES (5) ============
  "USOIL": "USOIL.R",     // WTI Crude Oil
  "UKOIL": "UKOIL.R",     // Brent Crude Oil
  "NGAS": "NGAS.R",       // Natural Gas
  "USOIL/EUR": "USOUEUR.R",
  "NGAS/EUR": "NGASEUR.R",

  // ============ CRYPTOCURRENCIES (30+) ============
  "BTC/USD": "BTCUSD.R",
  "ETH/USD": "ETHUSD.R",
  "BNB/USD": "BNBUSD.R",
  "SOL/USD": "SOLUSD.R",
  "XRP/USD": "XRPUSD.R",
  "ADA/USD": "ADAUSD.R",
  "DOGE/USD": "DOGEUSD.R",
  "AVAX/USD": "AVAXUSD.R",
  "MATIC/USD": "MATICUSD.R",
  "LTC/USD": "LTCUSD.R",
  "XLM/USD": "XLMUSD.R",
  "LINK/USD": "LINKUSD.R",
  "UNI/USD": "UNIUSD.R",
  "AAVE/USD": "AAVEUSD.R",
  "SUSHI/USD": "SUSHIUSD.R",
  "CRV/USD": "CRVUSD.R",
  "ARB/USD": "ARBUSD.R",
  "OP/USD": "OPUSD.R",
  "NEAR/USD": "NEARUSD.R",
  "ATOM/USD": "ATOMUSD.R",
  "ALGO/USD": "ALGOUSD.R",
  "VET/USD": "VETUSD.R",
  "ICP/USD": "ICPUSD.R",
  "MANA/USD": "MANAUSD.R",
  "SAND/USD": "SANDUSD.R",
  "GALA/USD": "GALAUSD.R",
  "APT/USD": "APTUSD.R",
  "SUI/USD": "SUIUSD.R",
  "SEI/USD": "SEIUSD.R",
  "JUP/USD": "JUPUSD.R",

  // ============ INDICES (12) ============
  "SPX500": "SPX500.R",   // S&P 500
  "NAS100": "NAS100.R",   // Nasdaq 100
  "US30": "US30.R",       // Dow Jones 30
  "US2000": "US2000.R",   // Russell 2000
  "EU50": "EU50.R",       // Stoxx Europe 50
  "FRAX40": "FRAX40.R",   // CAC 40
  "DEUSTCH40": "DEUSTCH40.R",  // DAX
  "UK100": "UK100.R",     // FTSE 100
  "JPN225": "JPN225.R",   // Nikkei 225
  "CHN50": "CHN50.R",     // China H Shares
  "HSTECH": "HSTECH.R",   // Hang Seng Tech
  "SINSE": "SINSE.R",     // Strait Times Index

  // ============ STOCKS — US (50+) ============
  // Tech
  "AAPL": "AAPL.US",
  "MSFT": "MSFT.US",
  "GOOGL": "GOOGL.US",
  "META": "META.US",
  "AMZN": "AMZN.US",
  "NVDA": "NVDA.US",
  "TSLA": "TSLA.US",
  "IBM": "IBM.US",
  "INTC": "INTC.US",
  "CSCO": "CSCO.US",

  // Financial
  "JPM": "JPM.US",
  "BAC": "BAC.US",
  "WFC": "WFC.US",
  "GS": "GS.US",
  "BLK": "BLK.US",
  "VTSAX": "VTSAX.US",

  // Healthcare
  "JNJ": "JNJ.US",
  "UNH": "UNH.US",
  "PFE": "PFE.US",
  "ABBV": "ABBV.US",
  "MRK": "MRK.US",

  // Energy
  "XOM": "XOM.US",
  "CVX": "CVX.US",
  "COP": "COP.US",

  // Consumer
  "WMT": "WMT.US",
  "KO": "KO.US",
  "MCD": "MCD.US",
  "NKE": "NKE.US",
  "HD": "HD.US",
  "COST": "COST.US",

  // Industrial
  "BA": "BA.US",
  "GE": "GE.US",
  "CAT": "CAT.US",
  "DAL": "DAL.US",

  // Communications
  "T": "T.US",
  "VZ": "VZ.US",
  "DIS": "DIS.US",
  "NFLX": "NFLX.US",

  // Additional
  "V": "V.US",
  "MA": "MA.US",
  "AXP": "AXP.US",
  "CCI": "CCI.US",
  "KMI": "KMI.US",
  "PG": "PG.US",
  "LMTD": "LMTD.US",
  "RTX": "RTX.US",

  // ============ STOCKS — EU (35+) ============
  // UK
  "LLOY": "LLOY.UK",
  "HSBA": "HSBA.UK",
  "AZN": "AZN.UK",
  "GSK": "GSK.UK",
  "SHEL": "SHEL.UK",
  "BP": "BP.UK",
  "RIO": "RIO.UK",
  "BARC": "BARC.UK",

  // Germany
  "SAP": "SAP.DE",
  "SIE": "SIE.DE",
  "VOW": "VOW.DE",
  "BMW": "BMW.DE",
  "BAS": "BAS.DE",
  "MUV2": "MUV2.DE",
  "ADS": "ADS.DE",

  // France
  "ASML": "ASML.NL",
  "OR": "OR.FR",
  "MC": "MC.FR",
  "ENGI": "ENGI.FR",
  "FDR": "FDR.FR",

  // Switzerland
  "NOVN": "NOVN.SW",
  "RHHBY": "RHHBY.SW",
  "GEBN": "GEBN.SW",

  // Spain/Italy/Nordic
  "TELEFONICA": "TELEFONICA.ES",
  "EOAN": "EOAN.DE",
  "TELIA": "TELIA.SE",
  "SWEDA": "SWEDA.SE",

  // ============ ETFs & FUNDS (20) ============
  // Gold/Silver
  "GLD": "GLD.US",
  "SLV": "SLV.US",
  "GLL": "GLL.US",

  // Oil/Energy
  "USO": "USO.US",
  "DBC": "DBC.US",

  // Broad Market
  "VTI": "VTI.US",
  "VOO": "VOO.US",
  "QQQ": "QQQ.US",
  "IWM": "IWM.US",

  // International
  "VEA": "VEA.US",
  "VWO": "VWO.US",
  "EWJ": "EWJ.US",
  "FXI": "FXI.US",

  // Bonds
  "TLT": "TLT.US",
  "IEF": "IEF.US",
  "SHY": "SHY.US",
  "HYG": "HYG.US",
  "LQD": "LQD.US",

  // Dividend/Other
  "SCHD": "SCHD.US",
  "VYM": "VYM.US",

  // ============ COMMODITIES (15) ============
  // (Metals + Agriculture/Softs)
  "WHEAT": "WHEAT.R",
  "CORN": "CORN.R",
  "SOYBEAN": "SOYBEAN.R",
  "COFFEE": "COFFEE.R",
  "SUGAR": "SUGAR.R",
  "COCOA": "COCOA.R",
  "COTTON": "COTTON.R",
  "ORANGE_JUICE": "ORANGEJUICE.R",
  "IRON_ORE": "IRONORE.R",
  "PALLADIUM": "PALLADIUM.R",
  "COAL": "COAL.R",
  "ALUMINUM": "ALUMINUM.R",
};

// ============================================================
// SYMBOL FORMAT REFERENCE
// GatesFX TradeLocker Symbol Formats:
//   Forex:      EURUSD.R
//   Metals:     XAUUSD.R
//   Crypto:     BTCUSD.R
//   Indices:    SPX500.R
//   Stocks-US:  AAPL.US
//   Stocks-EU:  SAP.DE (Germany), OR.FR (France), etc.
//   ETFs:       GLD.US
//   Energies:   USOIL.R, NGAS.R
// ============================================================

// Helper function: Get GatesFX symbol from Twelve Data symbol
export function getGatesFXSymbol(tdSymbol) {
  return SYMBOL_ROUTING[tdSymbol] || null;
}

// Helper function: Resolve contract spec per GatesFX asset
export function getGatesFXContractSpec(gatesfxSymbol) {
  // This would be populated with real contract specs from GatesFX
  // For now, returns a generic spec (update with real values from GatesFX API)
  const specs = {
    // Forex: standard lot = 100k
    "EURUSD.R": { perPoint: 100000, unit: "lots", note: "1 lot = 100k" },
    "GBPUSD.R": { perPoint: 100000, unit: "lots", note: "1 lot = 100k" },
    
    // Metals: standard lot = 100 oz
    "XAUUSD.R": { perPoint: 100, unit: "lots", note: "1 lot = 100 oz" },
    "XAGUSD.R": { perPoint: 5000, unit: "lots", note: "1 lot = 5000 oz" },
    
    // Crypto: varies, typically 1 unit
    "BTCUSD.R": { perPoint: 1, unit: "coins", note: "1 unit = 1 BTC" },
    "ETHUSD.R": { perPoint: 1, unit: "coins", note: "1 unit = 1 ETH" },
    
    // Stocks: 1 share
    "AAPL.US": { perPoint: 1, unit: "shares", note: "1 share = $1 move" },
    "MSFT.US": { perPoint: 1, unit: "shares", note: "1 share = $1 move" },
    
    // Indices: varies by index
    "SPX500.R": { perPoint: 100, unit: "index units", note: "1 contract = 100 points" },
    "NAS100.R": { perPoint: 100, unit: "index units", note: "1 contract = 100 points" },
  };
  
  return specs[gatesfxSymbol] || { perPoint: 1, unit: "units", note: "Default spec" };
}

// ============================================================
// MULTI-ACCOUNT ROUTING & POSITION RESIZING
// ============================================================

// Import account management
import { getAccountConfig, listAccountKeys } from "./_accounts.mjs";

import { ENV } from "../../shims/env.mjs";
// Per-asset dollar-per-point value (for position sizing)
function perPoint(cls, symbol) {
  const c = String(cls || "").toLowerCase();
  if (symbol === "XAU/USD") return 100;      // 1 lot = 100oz, $100/$1 move
  if (symbol === "XAG/USD") return 5000;
  if (symbol === "WTI/USD" || symbol === "USOIL") return 1000;
  if (c === "forex" && /JPY/.test(symbol)) return 1000;
  if (c === "forex") return 100000;           // 1 lot = 100k units
  if (c === "crypto") return 1;               // 1 unit = $1 per $1 move
  if (c === "stocks" || c === "stocks-usa" || c === "stocks-eu") return 1;  // 1 share
  if (c === "indices") return 100;            // 1 contract = 100 points
  if (c === "etfs") return 1;                 // 1 share
  return 1;                                   // Default: 1 unit
}

// Recompute position size for a target account from its balance and risk%
// Ensures risk is proportional, not literal lot size copied
export function resizeForAccount(setup, accountBalance, riskPct) {
  const bal = parseFloat(accountBalance);
  const risk = parseFloat(riskPct);
  if (!bal || bal <= 0 || !risk || risk <= 0) return 0; // unfunded → no trade
  const stopDist = Math.abs(Number(setup.entry) - Number(setup.stopLoss));
  if (!stopDist) return 0;
  const dollarRisk = bal * (risk / 100);
  const pp = perPoint(setup.cls, setup.symbol);
  const raw = dollarRisk / (stopDist * pp);
  // round: sub-1 sizes to 2-3dp, larger to 2dp
  return raw < 1 ? +raw.toFixed(3) : +raw.toFixed(2);
}

// Resolve which account(s) to execute a setup on
// Returns array of { key, config } for placement
export function resolveTargets(setup) {
  const mode = (setup.routingMode || ENV.ROUTING_MODE || "single").toLowerCase();

  if (mode === "twin") {
    // Demo + Live simultaneously, each resized per their balance
    const demoKey = ENV.TWIN_DEMO_KEY || firstKeyOfType("demo");
    const liveKey = ENV.TWIN_LIVE_KEY || firstKeyOfType("live");
    return [demoKey, liveKey]
      .filter(Boolean)
      .map(k => ({ key: k, config: safeConfig(k) }))
      .filter(t => t.config);
  }

  if (mode === "copy") {
    // Primary account + copy to targets, each resized
    const primary = setup.accountKey || ENV.DEFAULT_ACCOUNT_KEY || "GATESFX_DEMO";
    const targets = (ENV.COPY_TARGET_KEYS || "").split(",").map(s => s.trim()).filter(Boolean);
    const all = [primary, ...targets];
    return [...new Set(all)]
      .map(k => ({ key: k, config: safeConfig(k) }))
      .filter(t => t.config);
  }

  if (mode === "accounts" || mode === "list") {
    // Explicit list of accounts from setup or env
    if (setup.accountKey) {
      const cfg = safeConfig(setup.accountKey);
      return cfg ? [{ key: setup.accountKey, config: cfg }] : [];
    }
    const keys = Array.isArray(setup.accountKeys) && setup.accountKeys.length
      ? setup.accountKeys.map(s => String(s).trim()).filter(Boolean)
      : (ENV.ACCOUNT_KEYS || "").split(",").map(s => s.trim()).filter(Boolean);
    return [...new Set(keys)]
      .map(k => ({ key: k, config: safeConfig(k) }))
      .filter(t => t.config);
  }

  // Default: single account
  const key = setup.accountKey || ENV.DEFAULT_ACCOUNT_KEY || "GATESFX_DEMO";
  const cfg = safeConfig(key);
  return cfg ? [{ key, config: cfg }] : [];
}

// Safe wrapper for account config retrieval
function safeConfig(key) {
  try {
    return getAccountConfig(key);
  } catch {
    return null;
  }
}

// Find first account key of a given type (demo or live)
function firstKeyOfType(type) {
  const want = type.toLowerCase();
  for (const k of listAccountKeys()) {
    const isLive = /LIVE/.test(k);
    if ((want === "live") === isLive) {
      if (safeConfig(k)) return k;
    }
  }
  return null;
}

// ============================================================
// TOTAL SYMBOLS: 300+
// Updated: June 27, 2026
// ============================================================
