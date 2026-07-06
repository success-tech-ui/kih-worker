// ============================================================
// KIH Market Hours — weekend + daily session closure detection
//
// Why this exists: on-demand auto-execute (scan-now.mjs, via
// runScanValidatedWithLiveLink / the confirm-less demo-auto path)
// had no awareness of when the underlying market for a graded
// setup is actually open. It would grade a setup, try to place it,
// and get back a confusing broker error like "SL orders are
// forbidden by trade session status" — which is really just
// TradeLocker's way of saying "no session is open for this
// instrument right now," whether that's because it's the weekend,
// outside a stock's cash-session hours, a US market holiday, or a
// futures instrument's brief daily settlement break.
//
// This module models three layers, checked per asset class:
//   1. Weekend blackout      — Forex/Metals/Energies/Indices/Commodities
//   2. Daily settlement break — Metals/Energies/Indices/Commodities
//   3. Cash-session hours + holiday calendar — ETFs (stocks)
// Crypto is always open and skips all three.
//
// Known limitations (documented rather than silently wrong):
//   - The daily settlement break window (~5-6pm ET) is a broker-
//     agnostic approximation of the CME/COMEX/ICE-style futures
//     maintenance break. Exact minute-level timing varies slightly
//     by instrument and liquidity provider.
//   - "Indices" here is treated as a single near-24hr futures/CFD
//     class. US indices (US30/SPX500/NAS100) fit this well; some
//     international cash indices (e.g. GER40, UK100) actually have
//     narrower local exchange hours — add per-symbol overrides
//     below (see OVERRIDE_HOURS) if a broker rejects those outside
//     their real session.
//   - CASH_MARKET_HOLIDAYS_2026 / CASH_EARLY_CLOSE_2026 are the
//     official NYSE/Nasdaq calendar for 2026 ONLY (source:
//     nyse.com/markets/hours-calendars). This list must be refreshed
//     every year — it will NOT auto-roll into 2027.
// ============================================================

// Trades 24/7 — skips every check below.
const ALWAYS_OPEN_CLASSES = new Set(["Crypto"]);

// Stocks/ETFs follow the real NYSE/Nasdaq cash session instead of a
// near-24hr futures/CFD schedule.
const CASH_SESSION_CLASSES = new Set(["ETFs"]);

// Near-24hr futures/CFD classes: weekend blackout + a brief daily
// settlement break, but otherwise open essentially all day.
const DAILY_BREAK_CLASSES = new Set(["Metals", "Energies", "Indices", "Commodities"]);

// ---- Layer 1: weekend blackout (UTC-based — standard FX week) ----
// Closed Friday 22:00 UTC through Sunday 22:00 UTC. This is the
// conventional global session boundary quoted in UTC/GMT regardless
// of the trader's local timezone.
function isWeekendClosed(date) {
  const day = date.getUTCDay();   // 0 = Sun ... 6 = Sat
  const hour = date.getUTCHours();
  if (day === 6) return true;                // all day Saturday
  if (day === 0) return hour < 22;           // Sunday, before 22:00 UTC reopen
  if (day === 5) return hour >= 22;          // Friday, after 22:00 UTC close
  return false;
}

// ---- Shared helper: read wall-clock date/time in America/New_York,
// DST-aware, without pulling in a timezone library. ----
function nyParts(date) {
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    year: "numeric", month: "2-digit", day: "2-digit",
    weekday: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  });
  const p = Object.fromEntries(fmt.formatToParts(date).map(x => [x.type, x.value]));
  return {
    dateStr: `${p.year}-${p.month}-${p.day}`,
    weekday: p.weekday,                                         // "Mon".."Sun"
    hourFraction: Number(p.hour) + Number(p.minute) / 60,        // e.g. 9.5 = 9:30am ET
  };
}

// ---- Layer 2: daily settlement break for futures/CFD classes ----
// ~5-6pm ET, when CME/COMEX/ICE-linked feeds pause for daily rollover.
const DAILY_BREAK_START_ET = 17;  // 5:00pm ET
const DAILY_BREAK_END_ET = 18;    // 6:00pm ET

function isDailyBreak(date) {
  const { weekday, hourFraction } = nyParts(date);
  if (weekday === "Sat" || weekday === "Sun") return false; // weekend layer already covers this
  return hourFraction >= DAILY_BREAK_START_ET && hourFraction < DAILY_BREAK_END_ET;
}

// ---- Layer 3: NYSE/Nasdaq cash session (stocks/ETFs) ----
// Regular session: 9:30am-4:00pm ET, Monday-Friday.
const CASH_OPEN_ET = 9.5;
const CASH_CLOSE_ET = 16;

// Official 2026 NYSE/Nasdaq holiday calendar (full-day closures).
// Source: https://www.nyse.com/markets/hours-calendars — refresh yearly.
const CASH_MARKET_HOLIDAYS_2026 = [
  "2026-01-01", // New Year's Day
  "2026-01-19", // Martin Luther King, Jr. Day
  "2026-02-16", // Washington's Birthday (Presidents Day)
  "2026-04-03", // Good Friday
  "2026-05-25", // Memorial Day
  "2026-06-19", // Juneteenth National Independence Day
  "2026-07-03", // Independence Day observed (July 4 falls on a Saturday)
  "2026-09-07", // Labor Day
  "2026-11-26", // Thanksgiving Day
  "2026-12-25", // Christmas Day
];

// Official 2026 early-close days — session ends at 1:00pm ET instead of 4:00pm.
const CASH_EARLY_CLOSE_2026 = {
  "2026-11-27": 13, // Day after Thanksgiving
  "2026-12-24": 13, // Christmas Eve
};

function isCashSessionOpen(date) {
  const { dateStr, weekday, hourFraction } = nyParts(date);

  if (weekday === "Sat" || weekday === "Sun") {
    return { open: false, reason: "US exchanges are closed for the weekend (NYSE/Nasdaq cash session runs Mon–Fri, 9:30am–4:00pm ET)." };
  }
  if (CASH_MARKET_HOLIDAYS_2026.includes(dateStr)) {
    return { open: false, reason: `US exchanges are closed today (${dateStr}) for a market holiday.` };
  }
  const closeEt = CASH_EARLY_CLOSE_2026[dateStr] ?? CASH_CLOSE_ET;
  if (hourFraction < CASH_OPEN_ET || hourFraction >= closeEt) {
    const closeLabel = closeEt === 13 ? "1:00pm ET (early close)" : "4:00pm ET";
    return { open: false, reason: `Outside regular US market hours (NYSE/Nasdaq cash session is 9:30am–${closeLabel}, Mon–Fri).` };
  }
  return { open: true };
}

// Returns { open: true } or { open: false, reason }.
export function isMarketOpen(cls, date = new Date()) {
  const c = String(cls || "").trim();

  if (ALWAYS_OPEN_CLASSES.has(c)) return { open: true };

  if (CASH_SESSION_CLASSES.has(c)) {
    return isCashSessionOpen(date);
  }

  // Weekend blackout applies to every remaining class (Forex, Metals,
  // Energies, Indices, Commodities, and any unlisted class as a safe
  // default).
  if (isWeekendClosed(date)) {
    return {
      open: false,
      reason: `${c || "This market"} is closed for the weekend (reopens Sunday 22:00 UTC / 5pm ET) — crypto is the only asset class that trades through the weekend.`,
    };
  }

  if (DAILY_BREAK_CLASSES.has(c) && isDailyBreak(date)) {
    return {
      open: false,
      reason: `${c} is in its brief daily settlement break (~5-6pm ET) — this clears within the hour, try again shortly.`,
    };
  }

  // Forex (and anything else unclassified): 24/5, no daily break.
  return { open: true };
}
