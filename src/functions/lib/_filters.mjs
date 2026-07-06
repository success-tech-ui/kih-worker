// ============================================================
// KIH Trade Quality Filter Engine
// Reads tradeFilters.json and runs each enabled filter against
// a scoreConfluence() result. Returns a full filter dashboard:
// which filters ran, what they checked, pass/fail, reason, and
// the final accept/reject verdict with a human-readable summary.
//
// Usage:
//   import { runFilters, fmtFilterDashboard } from "./_filters.mjs";
//   const verdict = await runFilters(confluenceResult, { openPositions: [] });
//   // verdict.accepted → boolean
//   // verdict.dashboard → array of filter results
//   // verdict.summary  → human-readable string
// ============================================================

import tradeFiltersConfig from "../tradeFilters.json" with { type: "json" };
import { getCommercialBias } from "./_intel-aggregate.mjs";

// Load filters config once per cold start.
//
// WORKERS NOTE: the original Netlify version read tradeFilters.json off
// disk at runtime via fs.readFile(), trying several candidate paths
// because esbuild's dependency tracer doesn't see fs-based reads and the
// deployed /var/task layout didn't always mirror the repo 1:1. Cloudflare
// Workers has no filesystem at all (no fs, no /var/task), so that whole
// problem disappears: tradeFilters.json is now a normal static JSON
// import, bundled directly into the Worker at build time. Editing the
// file still works exactly the same way (change the JSON, redeploy) —
// there's just no more multi-path fallback because there's no path to
// resolve anymore.
let _config = null;
export async function loadConfig() {
  if (_config) return _config;
  _config = tradeFiltersConfig;
  return _config;
}

// ---- Individual filter functions ----
// Each returns: { name, enabled, threshold, actual, passed, reason }

function filterGlobalFloor(c, cfg, opts = {}) {
  const f = cfg.globalFloor;
  if (!f?.enabled) return null;

  // Determine the effective floor based on TA confirmation quality.
  // trendGateFloor → setup had strong-trend ADX + EMA stack override (highest confidence).
  // taVerifiedFloor → setup was real-candle TA verified (good confidence).
  // minimumScore    → base floor for all other setups.
  const baseFloor = f.minimumScore ?? 55;
  const taFloor = f.taVerifiedFloor ?? baseFloor;
  const tgFloor = f.trendGateFloor ?? taFloor;

  const { taVerified = false, trendGateApplied = false } = opts;
  const effectiveFloor = trendGateApplied ? tgFloor : taVerified ? taFloor : baseFloor;
  const floorLabel = trendGateApplied ? `${tgFloor} (trend-gate)` : taVerified ? `${taFloor} (TA-verified)` : `${baseFloor} (base)`;

  const scorePassed = c.score >= effectiveFloor;
  const required = f.requiredActionability ?? "go";
  const actionPassed = required === "any" || c.actionability === required;
  const passed = scorePassed && actionPassed;
  return {
    name: "Minimum Score Floor",
    group: "Global",
    enabled: true,
    threshold: `score ≥ ${floorLabel} AND actionability = "${required}"`,
    actual: `score ${c.score}, actionability "${c.actionability}"`,
    passed,
    reason: passed
      ? `Score ${c.score} clears the floor (${floorLabel}), actionability is "${c.actionability}"`
      : !scorePassed
        ? `Score ${c.score} is below minimum ${floorLabel}`
        : `Actionability "${c.actionability}" — need "${required}" to proceed`,
    fatal: true  // if this fails, skip remaining filters
  };
}

function filterHTFBiasConflict(c, cfg) {
  const f = cfg.structure?.rejectConflictingHTFBias;
  if (!f?.enabled) return { name: "HTF Bias Conflict", group: "Structure", enabled: false, passed: true, reason: "Filter disabled" };
  const daily = c.timeframes?.find(t => t.tf === "daily");
  const h4    = c.timeframes?.find(t => t.tf === "h4");
  if (!daily || !h4) return { name: "HTF Bias Conflict", group: "Structure", enabled: true, passed: true, reason: "Daily or 4H data not available — skipped" };
  const threshold = f.penaltyThreshold ?? -0.15;
  // Conflict = daily and 4H dirScores have opposite signs with meaningful magnitude
  const conflict = daily.dirScore * h4.dirScore < 0
    && Math.abs(daily.dirScore) > Math.abs(threshold)
    && Math.abs(h4.dirScore) > Math.abs(threshold);
  return {
    name: "Daily/4H Bias Conflict",
    group: "Structure",
    enabled: true,
    threshold: "Daily and 4H must not oppose each other beyond threshold",
    // "indicator-composite" here (and in filterHTFConflict below) is deliberate —
    // this reads c.timeframes[].dirScore, a weighted blend of EMA/ADX/volume/BOS
    // votes, which is a DIFFERENT signal than the swing-structure bias the HTF
    // Top-Down Gate uses. Labeling it distinctly avoids the two reading as a
    // flat contradiction when they're actually two independent committee checks.
    actual: `Daily indicator-composite ${daily.lean} (${daily.dirScore}), 4H indicator-composite ${h4.lean} (${h4.dirScore})`,
    passed: !conflict,
    reason: conflict
      ? `Daily indicator-composite is ${daily.lean} but 4H is ${h4.lean} — timeframe conflict. Trade against HTF bias.`
      : `Daily indicator-composite (${daily.lean}) and 4H (${h4.lean}) align — no HTF conflict`
  };
}

// Shared trigger-TF resolution, used by any filter that needs to gate on
// "the timeframe an entry would actually trigger from". Priority: a frame
// with live "go" actionability, else the most granular intraday frame
// available (m15, then m5), else whatever's first (effectively daily).
// Previously several filters fell straight to c.timeframes?.[0] when no
// "go" signal existed — since breakdown is TF_ORDER-sorted (daily first),
// that silently meant "always test daily" even when m15/m5 data was
// present, conflating daily-level readings (ADX, volume) with entry-candle
// readings. Falling back to m15/m5 first keeps the gate meaningful even
// outside the exact moment of an actionable signal.
function resolveTriggerTF(c) {
  return c.timeframes?.find(t => t.actionability === "go")
    || c.timeframes?.find(t => t.tf === "m15")
    || c.timeframes?.find(t => t.tf === "m5")
    || c.timeframes?.[0];
}
export { resolveTriggerTF };

// Extracted to module scope (was a local literal inside runFilters()) so
// backtest.mjs's A/B cohort logic can reuse the exact same hard-gate list
// instead of hardcoding a second copy that could silently drift out of sync.
export const HARD_GATE_NAMES = new Set([
  "Minimum Score Floor",
  "Position Context",
  "HTF Top-Down Gate",       // daily must not actively oppose entry direction
  "Fibonacci OTE Entry",     // trend-continuation entries only — requires a 62-79% pullback into the last swing leg instead of chasing the raw breakout candle. See filterFibOTE() [2026-07-03].
  "Risk / Reward",           // below ~2:1 the math doesn't work regardless of setup quality
]);

// Names that are diagnostic/informational only and must NEVER be treated as
// a hard gate, even when filterMode is "all-filters" (which otherwise turns
// every enabled result into a hard gate by construction — see HARD_GATES
// below). "Direction Conflict" is data-triggered (pushed only when raw
// indicators disagree with the traded direction), was never part of the
// historical 11/12-filter count, and isn't listed in tradeFilters.json at
// all — so a config author has no way to "disable" it the way they can
// every real filter. Without this exclusion, all-filters mode could reject
// an otherwise-clean setup purely because it's a deliberate contrarian
// trade, which silently makes the system stricter than any backtest that
// didn't happen to hit this code path ever accounted for.
// "Volume Participation" [2026-07-02]: this is a confluence signal, not an
// invalidator — the codebase's own order-flow / market-structure logic (liquidity sweeps, stop
// hunts) explicitly happens on thin volume before the real move, so a rigid
// "volume ≥ X% of average" floor fights the methodology on exactly the
// setups it's designed to catch. It stays enabled (still runs, still costs
// grade points on a bad reading, still shows on the dashboard) but can never
// single-handedly veto a trade in all-filters mode, same treatment as
// Direction Conflict above.
export const ADVISORY_ONLY_NAMES = new Set([
  "Direction Conflict",
  "Volume Participation",
  "Premium/Discount Zone V2", // REVERTED TO ADVISORY [2026-07-04] — was promoted to a hard gate on 2026-07-02, but was rejecting live Gold/other setups too aggressively. Still runs, still scores/shows on the dashboard and in reports, but can no longer single-handedly veto a trade. See filterPremiumDiscountV2() further down for the full gate logic and its own path-breakdown notes (exempt/rejected-location/rejected-macro/rejected-noconfirm/confirmed).
]);

// Display/priority order for the dashboard, email, and summary. Grouped to
// read like an institutional trade-review checklist: hard safety gates →
// top-down technical bias (daily/HTF) → fundamental/institutional context
// (macro + COT "smart money") → structural location → confirmation breadth
// → trade math → portfolio constraints → advisory notes last. Filters not
// listed here (shouldn't normally happen) sort after everything named.
export const GATE_PRIORITY = [
  "Minimum Score Floor",
  "Position Context",
  "HTF Top-Down Gate",
  "Daily/4H Bias Conflict",
  "Daily Timeframe Alignment",
  "Institutional Alignment",
  "Macro Conflict",
  "Premium/Discount Zone V2",
  "Fibonacci OTE Entry",
  "Aligned Timeframes",
  "ADX Minimum",
  "Volume Participation",
  "Risk / Reward",
  "Correlated Exposure",
  "Direction Conflict",
];
function sortByGatePriority(results) {
  const rank = name => {
    const i = GATE_PRIORITY.indexOf(name);
    return i === -1 ? GATE_PRIORITY.length : i;
  };
  // Stable sort: Array.prototype.sort is guaranteed stable in modern V8/Node,
  // so equal-rank (unlisted) entries keep their original relative order.
  return [...results].sort((a, b) => rank(a.name) - rank(b.name));
}

// Promoted to live [2026-07-02] — see the big comment block above
// filterPremiumDiscountV2() for the backtest evidence (gold: 29→21 trades,
// 51.7%→57.1% win rate, PF 2.14→2.67; pooled across XAU/EUR/BTC: 40.8%→46.4%
// win rate, PF 1.56→1.93). filterPremiumDiscount() (V1) is kept below,
// unused, as a rollback reference — it's no longer called from runFilters().
export { filterPremiumDiscountV2 };

function filterADX(c, cfg) {
  const f = cfg.adx?.rejectNoTrend;
  if (!f?.enabled) return { name: "ADX Minimum", group: "ADX", enabled: false, passed: true, reason: "Filter disabled" };
  const minADX = f.minimumADX ?? 18;
  const triggerTF = resolveTriggerTF(c);
  if (!triggerTF) return { name: "ADX Minimum", group: "ADX", enabled: true, passed: true, reason: "No timeframe data — skipped" };

  // Read the raw adx object passed through from _confluence.mjs breakdown.
  // Previously this regex-parsed topReasons strings, which silently skipped
  // whenever ADX vote lost the top-3 slot to a higher-weight signal (Structure,
  // Breakout/Retest, etc.) — a situation that is structurally guaranteed on any
  // confirmed-trigger setup since Breakout/Retest has weight=2 > ADX max=1.0.
  const adxData = triggerTF.adx;
  if (!adxData || adxData.adx == null) {
    return { name: "ADX Minimum", group: "ADX", enabled: true, passed: true, reason: `ADX data not available for ${triggerTF.tf} — skipped` };
  }
  const adxVal = adxData.adx;
  const regime = adxData.regime || "unknown";
  const passed = adxVal >= minADX;
  return {
    name: "ADX Minimum",
    group: "ADX",
    enabled: true,
    threshold: `ADX ≥ ${minADX} on trigger timeframe`,
    actual: `ADX ${adxVal.toFixed(1)} (${regime}) on ${triggerTF.tf}`,
    passed,
    reason: passed
      ? `ADX ${adxVal.toFixed(1)} (${regime}) confirms trending conditions on ${triggerTF.tf}`
      : `ADX ${adxVal.toFixed(1)} below ${minADX} on ${triggerTF.tf} — market is ranging/choppy, signal is low-quality`
  };
}

function filterVolume(c, cfg) {
  const f = cfg.volume?.rejectLowVolume;
  if (!f?.enabled) return { name: "Volume Participation", group: "Volume", enabled: false, passed: true, reason: "Filter disabled" };
  const minRatio = f.minimumRatio ?? 0.7;
  const triggerTF = resolveTriggerTF(c);
  if (!triggerTF) return { name: "Volume Participation", group: "Volume", enabled: true, passed: true, reason: "No timeframe data — skipped" };

  // Read the raw volume object passed through from _confluence.mjs breakdown.
  // Previously this regex-parsed topReasons, which silently skipped whenever
  // volume lost the top-3 vote slot (guaranteed whenever a breakout/retest
  // trigger is present, since that vote has weight=2 > volume's confidence mult).
  // With the raw object available we can gate correctly on every setup type.
  const volData = triggerTF.volume;
  if (!volData || volData.ratio == null) {
    return { name: "Volume Participation", group: "Volume", enabled: true, passed: true, reason: `Volume data not available for ${triggerTF.tf} — skipped` };
  }

  const ratio = volData.ratio;
  const state = volData.state || "unknown";
  // Gate: reject if explicitly low AND below the configured ratio threshold
  const isLow = state === "low" || ratio < minRatio;
  const passed = !isLow;
  return {
    name: "Volume Participation",
    group: "Volume",
    enabled: true,
    threshold: `Volume ≥ ${(minRatio * 100).toFixed(0)}% of average on trigger timeframe`,
    actual: `Volume ratio ${ratio.toFixed(2)}x average (${state}) on ${triggerTF.tf}`,
    passed,
    reason: passed
      ? `Volume ratio ${ratio.toFixed(2)}x average (${state}) confirms participation on ${triggerTF.tf}`
      : `Low volume on ${triggerTF.tf} (${ratio.toFixed(2)}x, state: ${state}) — breakout/move not well-supported by participation`
  };
}

function filterPremiumDiscount(c, cfg) {
  const f = cfg.liquidity?.rejectPremiumDiscordance;
  if (!f?.enabled) return { name: "Premium/Discount Zone", group: "Liquidity", enabled: false, passed: true, reason: "Filter disabled" };
  const bias = c.bias; // "Long" | "Short" | "Neutral / Mixed"
  if (bias === "Neutral / Mixed") return { name: "Premium/Discount Zone", group: "Liquidity", enabled: true, passed: true, reason: "Neutral bias — zone check not applicable" };
  // Check daily or 4H dealing range zone
  const htf = c.timeframes?.find(t => t.tf === "daily") || c.timeframes?.find(t => t.tf === "h4");
  if (!htf) return { name: "Premium/Discount Zone", group: "Liquidity", enabled: true, passed: true, reason: "No HTF data for zone check — skipped" };
  // Read the raw dealingRange object directly, not a topReasons regex match.
  // The old approach matched against the top-3 highest-weight vote labels
  // per timeframe — dealing range is only a weight-1 vote, so it was
  // silently crowded out (and the gate silently skipped, passed:true)
  // whenever a stronger signal (Structure 1.5, Breakout/Retest 2, RSI
  // divergence 1.5, etc.) took the top-3 slots instead. Same class of bug
  // already fixed for ADX/Volume — this gates correctly on every setup now,
  // not just the ones where the zone happened to also be a top vote.
  const zone = htf.dealingRange?.zone;
  if (!zone) return { name: "Premium/Discount Zone", group: "Liquidity", enabled: true, passed: true, reason: "Zone not available — skipped" };
  const inPremium = zone.startsWith("premium");
  const inDiscount = zone.startsWith("discount");
  let passed = true;
  let reason = "";

  // --- STRATEGY FIX (June 2026): location-only gate replaced with
  // location + confirmation gate. ---
  // Backtest evidence: every accepted Long-from-discount trade in the
  // sample window stopped out (11/11), including 4 consecutive BTC
  // entries buying progressively deeper "discount" while price was
  // actually breaking down, not basing. Root cause: dealingRange()'s
  // zone is a static position-in-range read off a backward-looking
  // swing window — it tells you the location is *sensible* for a
  // reversal, but says nothing about whether a reversal is actually
  // underway. Order-flow / market-structure methodology is explicit that premium/discount is
  // meant to be used as a confluence factor, not a standalone trigger:
  // it should be combined with a liquidity sweep or a market structure
  // shift (MSS/CHoCH) in the trade's direction before the zone is
  // treated as confirmation to enter, rather than just a sensible price
  // to potentially enter at.
  //
  // We already compute both liquiditySweeps() and marketStructureShift()
  // per timeframe (see timeframeReport in _ta.mjs) — this wires those
  // into the gate instead of trusting zone location alone.
  if ((bias === "Long" && inPremium) || (bias === "Short" && inDiscount)) {
    // Still an outright reject — buying premium / selling discount is
    // against the location heuristic, confirmation can't save that.
    passed = false;
    reason = bias === "Long"
      ? `Long signal but price is in PREMIUM on ${htf.tf} — buying at the top of the range. Wait for discount.`
      : `Short signal but price is in DISCOUNT on ${htf.tf} — selling at the bottom of the range. Wait for premium.`;
  } else {
    // Zone location agrees with bias (Long-in-discount or Short-in-premium).
    // That alone is no longer sufficient — require a confirming sweep or
    // MSS/CHoCH on the same timeframe before passing.
    const wantSignal = bias === "Long" ? "bullish" : "bearish";
    const sweeps = htf.liquiditySweeps;
    const mss = htf.mss;

    const sweepConfirms = !!(
      sweeps && (
        (wantSignal === "bullish" && sweeps.activeBullishSweep) ||
        (wantSignal === "bearish" && sweeps.activeBearishSweep)
      )
    );
    const mssConfirms = !!(mss && mss.choch === wantSignal);

    const requireConfirmation = f.requireConfirmation !== false; // default ON
    const confirmed = sweepConfirms || mssConfirms;

    // --- STRATEGY FIX #2 (June 2026): macro-trend alignment, at zero
    // extra cost ---
    // Wider backtest across XAU/NAS100/US30/EUR/GBP/ETH found the
    // confirmation fix above worked well for XAU (+0.67R expectancy,
    // 55.6% win) but lost money on NAS100/US30 (-0.40R/-0.50R) and
    // ETH/EUR. Root cause, traced through the actual accepted trades:
    // NAS100/US30 were in sustained multi-month uptrends (2024-2025),
    // but the per-bar `structure` label (lagging, swing-confirmation
    // based — see the original BTC diagnosis) repeatedly read "ranging"
    // or even "bearish" on the daily/4H, letting Short-from-premium
    // trades fire AGAINST the dominant trend. Order-flow / market-structure literature is
    // explicit and repeated on this exact mistake: "They only look for
    // longs in discount during uptrends and shorts in premium during
    // downtrends — never fighting the trend" / "buy in discount during
    // uptrends... sell in premium during downtrends... never fighting
    // the trend." The local swing-based structure label is too noisy to
    // be the trend reference for this; EMA50-vs-EMA200 on the same HTF
    // is the standard, far more stable macro-trend read — and it's
    // already computed for free in timeframeReport (ema20/50/200), just
    // never forwarded until now. Zero extra fetches, zero extra
    // indicator computation — this is purely wiring already-available
    // data into the gate.
    const requireMacroTrend = f.requireMacroTrendAlignment !== false; // default ON
    const ema50 = htf.ema50, ema200 = htf.ema200;
    let macroTrendOk = true; // default pass if EMA200 isn't available yet (short history)
    let macroTrendNote = "EMA200 not available on this HTF — macro-trend check skipped";
    if (ema50 != null && ema200 != null) {
      const macroBullish = ema50 > ema200;
      const macroBearish = ema50 < ema200;
      if (wantSignal === "bullish" && macroBearish) {
        macroTrendOk = false;
        macroTrendNote = `EMA50 < EMA200 on ${htf.tf} (macro downtrend) — Long-from-discount would be fighting the dominant trend`;
      } else if (wantSignal === "bearish" && macroBullish) {
        macroTrendOk = false;
        macroTrendNote = `EMA50 > EMA200 on ${htf.tf} (macro uptrend) — Short-from-premium would be fighting the dominant trend`;
      } else {
        macroTrendNote = `EMA50 ${macroBullish ? ">" : macroBearish ? "<" : "≈"} EMA200 on ${htf.tf} — macro trend agrees with ${bias}`;
      }
    }

    if (requireMacroTrend && !macroTrendOk) {
      passed = false;
      const zoneLabel = inPremium ? "premium" : "discount";
      reason = `${bias} signal, price in ${zoneLabel} on ${htf.tf} — but ${macroTrendNote}. Premium/discount reversal entries should never fight the macro trend.`;
    } else if (!requireConfirmation || confirmed) {
      passed = true;
      const zoneLabel = inPremium ? "premium" : "discount";
      if (confirmed) {
        const confirmBits = [];
        if (sweepConfirms) confirmBits.push("confirmed liquidity sweep");
        if (mssConfirms) confirmBits.push(`${wantSignal} MSS/CHoCH`);
        reason = `${bias} signal, price in ${zoneLabel} on ${htf.tf}, confirmed by ${confirmBits.join(" + ")}, and ${macroTrendNote} — zone is a reversal zone, not just a sensible location`;
      } else {
        reason = `${bias} signal, price in ${zoneLabel} on ${htf.tf} — zone alignment correct (confirmation requirement disabled in config), ${macroTrendNote}`;
      }
    } else {
      passed = false;
      const zoneLabel = inPremium ? "premium" : "discount";
      reason = `${bias} signal, price in ${zoneLabel} on ${htf.tf}, but NO confirming liquidity sweep or ${wantSignal} MSS/CHoCH on ${htf.tf} — location alone (no reversal confirmation), this is the discount/premium trap pattern. Wait for confirmation.`;
    }
  }

  return {
    name: "Premium/Discount Zone",
    group: "Liquidity",
    enabled: true,
    threshold: "Long only from discount + confirming sweep/MSS, Short only from premium + confirming sweep/MSS (HTF)",
    actual: zone,
    passed,
    reason
  };
}

// ============================================================
// PREMIUM/DISCOUNT ZONE V2 — regime-conditioned, %B-based
// Promoted to a HARD gate [2026-07-02], then REVERTED TO ADVISORY-ONLY
// [2026-07-04] (moved from HARD_GATE_NAMES to ADVISORY_ONLY_NAMES below)
// after it was found to be rejecting live setups (incl. Gold/XAU-USD) too
// aggressively in production. The filter itself is UNCHANGED — it still
// runs, still computes path/reason/actual on every candidate, and still
// shows up on the dashboard and in emailed reports — it just can no longer
// single-handedly veto a trade the way "Direction Conflict" and "Volume
// Participation" already couldn't. To re-promote it to a hard gate again,
// move its name from ADVISORY_ONLY_NAMES back into HARD_GATE_NAMES above.
//
// History: replaces V1 (filterPremiumDiscount(), kept unused for rollback
// reference). Promoted after backtest evidence across XAU/USD, EUR/USD,
// and BTC/USD (see new_rule_v2_zone_regime cohort in _backtest.mjs) showed
// a net improvement pooled across symbols. XAU/USD and BTC/USD both
// improved individually; EUR/USD's V2 cohort in that run was only 6 trades
// (too small to trust on its own) — worth re-checking with more history
// before leaning on EUR/USD-specific conclusions from V2.
//
// EMPIRICAL FINDING [2026-07-02, confirmed via zoneV2PathBreakdown across
// 255 pooled candidates]: in practice this gate is functioning almost
// entirely as a trend-continuation-only filter, not as the dual-path
// (continuation OR mean-reversion) gate it was designed to be. Path
// breakdown: exempt 27.1%, rejected-location 56.5%, rejected-macro 14.1%,
// rejected-noconfirm 1.6%, confirmed 0.8% (2 of 255). Every profitable
// trade in that run came through the "exempt" trend-continuation branch;
// the "confirmed" mean-reversion branch contributed nothing. This is
// structural, not a threshold-tuning problem: scoreConfluence() picks
// trade direction from multi-timeframe momentum/indicator alignment, so by
// the time enough timeframes agree on a direction, price has typically
// already moved toward the EXPENSIVE half of the range in that direction
// — the opposite of what the mean-reversion branch's location check
// (%B <= 0.5 for Long / >= 0.5 for Short) requires. A momentum-driven
// signal generator and a mean-reversion-shaped location filter are pulling
// in opposite directions by construction.
// Do NOT "fix" this by widening longMaxPctB/shortMinPctB below — market
// research on Bollinger-based mean-reversion systems is consistent that
// they degrade specifically in trending conditions (price can ride outside
// the bands for extended periods), so loosening the threshold would dilute
// what counts as "discount" until it starts re-admitting the same
// over-extended momentum entries the location check exists to filter out,
// rather than making the reversion signal more accurate. If mean-reversion
// coverage is wanted, it needs its own upstream signal path (e.g. a
// counter-trend/reversal candidate generator), not a looser gate bolted
// onto momentum-selected candidates.
// Also worth knowing: this filter's %B is a fixed rolling 20-period
// window (see bollinger() in _ta.mjs), while the OLD V1 zone/dealingRange()
// below measures "cheap vs expensive" off the last 3 swing pivots found by
// scanning the ENTIRE candle history it's given — in the backtest that
// history grows unboundedly, so V1's swing range can anchor to a pivot
// from months earlier. V1's zoneDiag.pctOfRange and this filter's %B are
// not measuring the same thing and were never expected to agree.
//
// Two changes from V1:
//   1. Location is measured via Bollinger %B (continuous, bounded-ish,
//      already computed for free in timeframeReport — no new fetch/calc)
//      instead of static swing-range pctOfRange (which is unbounded and
//      not meaningful past 100%).
//   2. In a TRENDING/STRONG-TREND regime (per adx().regime) where the
//      macro trend (EMA50 vs EMA200) already agrees with the trade
//      direction, the mean-reversion zone check is skipped entirely —
//      a trend-continuation trade shouldn't be judged by a filter built
//      to catch mean-reversion traps. The confirmation + macro-trend logic
//      from V1 (which WAS backtest-justified and is kept) still applies
//      in the non-exempt / ranging-regime path.
// ============================================================
function filterPremiumDiscountV2(c, cfg) {
  const f = cfg.liquidity?.rejectPremiumDiscordanceV2 ?? cfg.liquidity?.rejectPremiumDiscordance;
  const name = "Premium/Discount Zone V2";
  if (!f?.enabled) return { name, group: "Liquidity", enabled: false, passed: true, reason: "Filter disabled" };
  const bias = c.bias;
  if (bias === "Neutral / Mixed") return { name, group: "Liquidity", enabled: true, passed: true, reason: "Neutral bias — zone check not applicable" };

  const htf = c.timeframes?.find(t => t.tf === "daily") || c.timeframes?.find(t => t.tf === "h4");
  if (!htf) return { name, group: "Liquidity", enabled: true, passed: true, reason: "No HTF data for zone check — skipped" };

  const bb = htf.bollinger;
  if (!bb || bb.pctB == null) return { name, group: "Liquidity", enabled: true, passed: true, reason: "Bollinger %B not available — skipped" };

  const wantSignal = bias === "Long" ? "bullish" : "bearish";
  const regime = htf.adx?.regime || "unknown";
  const isTrendingRegime = regime === "trending" || regime === "strong-trend";

  const ema50 = htf.ema50, ema200 = htf.ema200;
  const haveMacro = ema50 != null && ema200 != null;
  const macroBullish = haveMacro && ema50 > ema200;
  const macroBearish = haveMacro && ema50 < ema200;
  const macroAgrees = (wantSignal === "bullish" && macroBullish) || (wantSignal === "bearish" && macroBearish);
  const macroFights = (wantSignal === "bullish" && macroBearish) || (wantSignal === "bearish" && macroBullish);

  // --- Exemption path: trending regime + macro trend agrees → this is a
  // continuation trade, not a mean-reversion play. Skip the zone check.
  if (isTrendingRegime && macroAgrees) {
    return {
      name, group: "Liquidity", enabled: true,
      threshold: "Trend-continuation exemption: regime=trending/strong-trend AND macro (EMA50/200) agrees with signal",
      actual: `regime=${regime}, %B=${bb.pctB}, macro agrees`,
      passed: true,
      path: "exempt", // trend-continuation exemption fired — zone check skipped entirely
      reason: `${bias} in ${regime} regime with macro trend agreement (EMA50 ${macroBullish ? ">" : "<"} EMA200 on ${htf.tf}) — continuation trade exempted from mean-reversion zone check (pctB=${bb.pctB}, position=${bb.position})`
    };
  }

  // --- Otherwise, mean-reversion path: require the "cheap" half of the
  // bands (bounded, quantifiable — not the unbounded swing-range measure)
  const longMaxPctB = f.longMaxPctB ?? 0.5;
  const shortMinPctB = f.shortMinPctB ?? 0.5;
  const locationOk = bias === "Long" ? bb.pctB <= longMaxPctB : bb.pctB >= shortMinPctB;

  if (!locationOk) {
    return {
      name, group: "Liquidity", enabled: true,
      threshold: `Long requires %B ≤ ${longMaxPctB}, Short requires %B ≥ ${shortMinPctB} (unless trend-continuation exempt)`,
      actual: `%B=${bb.pctB} (${bb.position}), regime=${regime}`,
      passed: false,
      path: "rejected-location",
      reason: `${bias} signal but %B=${bb.pctB} (${bb.position}) on ${htf.tf} — wrong side of the mean, not in ${regime} continuation regime either. Wait for the cheaper half or a confirmed trend regime.`
    };
  }

  if (macroFights) {
    return {
      name, group: "Liquidity", enabled: true,
      threshold: "Macro trend (EMA50 vs EMA200) must not oppose signal in the mean-reversion path",
      actual: `%B=${bb.pctB}, macro fights ${bias}`,
      passed: false,
      path: "rejected-macro",
      reason: `${bias} signal, %B=${bb.pctB} on ${htf.tf} agrees with location — but EMA50 ${macroBullish ? ">" : "<"} EMA200 opposes ${bias}. Never fight the macro trend on a mean-reversion entry.`
    };
  }

  // Location + macro trend both OK — still require confirmation (same
  // sweep/MSS logic as V1; this part of the original reasoning wasn't
  // what caused the false rejections, so it's kept as-is).
  const requireConfirmation = f.requireConfirmation !== false;
  const sweeps = htf.liquiditySweeps;
  const mss = htf.mss;
  const sweepConfirms = !!(sweeps && ((wantSignal === "bullish" && sweeps.activeBullishSweep) || (wantSignal === "bearish" && sweeps.activeBearishSweep)));
  const mssConfirms = !!(mss && mss.choch === wantSignal);
  const confirmed = sweepConfirms || mssConfirms;

  if (requireConfirmation && !confirmed) {
    return {
      name, group: "Liquidity", enabled: true,
      threshold: "Mean-reversion entries require a confirming sweep or MSS/CHoCH",
      actual: `%B=${bb.pctB}, no confirmation`,
      passed: false,
      path: "rejected-noconfirm",
      reason: `${bias} signal, %B=${bb.pctB} on ${htf.tf}, location+macro OK — but no confirming liquidity sweep or ${wantSignal} MSS/CHoCH. Location alone isn't enough in a ranging/non-trending regime.`
    };
  }

  const confirmBits = [];
  if (sweepConfirms) confirmBits.push("confirmed liquidity sweep");
  if (mssConfirms) confirmBits.push(`${wantSignal} MSS/CHoCH`);
  return {
    name, group: "Liquidity", enabled: true,
    threshold: "Long requires %B ≤ 0.5 + confirmation, Short requires %B ≥ 0.5 + confirmation (or trend-continuation exempt)",
    actual: `%B=${bb.pctB}, regime=${regime}`,
    passed: true,
    path: "confirmed",
    reason: `${bias} signal, %B=${bb.pctB} (${bb.position}) on ${htf.tf}${confirmed ? `, confirmed by ${confirmBits.join(" + ")}` : ""}, macro trend agrees — mean-reversion entry validated`
  };
}

// ============================================================
// FIBONACCI OTE ENTRY REFINEMENT — trend-continuation entries only
// ADDED [2026-07-03] in direct response to the filterPremiumDiscountV2
// finding above: the "exempt" trend-continuation path is where every
// profitable trade in this system's backtests has come from, and it was
// entering at raw currentCandle.close with no entry-timing refinement at
// all. _ta.mjs already computes a proper Fibonacci OTE (Optimal Trade
// Entry) zone per timeframe via oteZone() — bounded to a 60-candle lookback
// (NOT the unbounded swings() history-scan that broke V1's dealingRange(),
// see the big comment above filterPremiumDiscountV2()) — but until now
// nothing read that field; it was computed and discarded on every scan.
//
// Deliberately scoped narrow, per the market-research conclusion already
// reached on this exact question:
//   - Only applies when filterPremiumDiscountV2's path is "exempt" (trend
//     continuation). It does NOT gate the mean-reversion ("confirmed")
//     path, which already has its own location+macro+confirmation logic
//     and isn't what this is meant to refine.
//   - It is an ENTRY-TIMING check, not a fresh direction/location filter:
//     it asks "has price pulled back to a sane place to buy/sell this
//     continuation," not "should this trade happen at all." The classic
//     Fibonacci Optimal Trade Entry (OTE) zone is specifically an entry-refinement tool for confirmed-trend
//     setups (buy the 62-79% pullback, not the breakout candle) — this is
//     that, applied to the one path that's actually carrying this
//     system's edge.
// Known trade-off (flagged, not hidden): requiring a live pullback into
// the OTE zone will reduce trade COUNT on the exempt path — some
// continuation setups fire without ever retracing that far before running.
// Per-symbol sample sizes here are already small (17-18 trades), so watch
// setupsFound / v2ExemptPass trend downward in the next backtest run and
// treat any win-rate change on fewer than ~30 trades as provisional, not
// confirmed — same caution that applies to every other threshold in this
// file. Toggle liquidity.requireFibOTEOnContinuation.enabled to false to
// revert to the old behavior (continuation trades enter at raw close,
// no Fib check) without touching this function.
// ============================================================
function filterFibOTE(c, cfg) {
  const name = "Fibonacci OTE Entry";
  const f = cfg.liquidity?.requireFibOTEOnContinuation;
  if (!f?.enabled) return { name, group: "Liquidity", enabled: false, passed: true, reason: "Filter disabled" };
  const bias = c.bias;
  if (bias === "Neutral / Mixed") return { name, group: "Liquidity", enabled: true, passed: true, reason: "Neutral bias — OTE check not applicable" };

  // Only refine entries on the trend-continuation ("exempt") path — the
  // mean-reversion ("confirmed") path already has its own location and
  // confirmation requirements and isn't what this check is for.
  const zoneV2 = filterPremiumDiscountV2(c, cfg);
  if (zoneV2.path !== "exempt") {
    return {
      name, group: "Liquidity", enabled: true, passed: true,
      path: "na",
      reason: `Zone path is "${zoneV2.path || "n/a"}", not "exempt" — OTE entry timing only applies to trend-continuation trades. No adjustment made.`
    };
  }

  const htf = c.timeframes?.find(t => t.tf === "daily") || c.timeframes?.find(t => t.tf === "h4");
  const ote = htf?.ote;
  const requireGolden = f.requireGoldenPocket === true;

  if (!ote || ote.ote === null || !ote.direction) {
    // Fail OPEN, not closed: missing swing data isn't evidence the entry is
    // bad, it just means the OTE check can't run — same "skip gracefully"
    // pattern every other filter here uses when a required input is absent
    // (see filterPremiumDiscountV2's Bollinger/HTF guards above).
    return {
      name, group: "Liquidity", enabled: true, passed: true,
      path: "na",
      reason: "Insufficient swing data for an OTE read on this bar — entry left at raw price, uncontested."
    };
  }

  if (ote.direction !== bias) {
    // The most recent swing leg doesn't match the trade's own direction
    // (e.g. it found a bearish leg while we're taking a Long) — same
    // "can't evaluate" situation as missing data, not a rejection.
    return {
      name, group: "Liquidity", enabled: true, passed: true,
      path: "na",
      reason: `Most recent swing leg on ${htf.tf} is ${ote.direction}-shaped, doesn't match ${bias} — OTE not evaluable this bar, entry left as-is.`
    };
  }

  const qualifies = requireGolden ? ote.atGoldenPocket : ote.inOTE;
  if (!qualifies) {
    return {
      name, group: "Liquidity", enabled: true,
      threshold: requireGolden
        ? `Price must be in the golden pocket (62-79%, 70.5% center) of the last ${bias.toLowerCase()} swing leg`
        : `Price must be in the OTE zone (62-79% retracement) of the last ${bias.toLowerCase()} swing leg`,
      actual: `%pos vs swing: ${ote.quality}, currentPrice=${ote.currentPrice}, swingHigh=${ote.swingHigh}, swingLow=${ote.swingLow}`,
      passed: false,
      path: "rejected-no-pullback",
      reason: `${bias} continuation setup on ${htf.tf}, but price (${ote.currentPrice}) hasn't pulled back into the ${requireGolden ? "golden pocket" : "OTE zone"} of the last swing leg (high ${ote.swingHigh} / low ${ote.swingLow}, 62%=${ote.ote62}, 70.5%=${ote.ote705}, 79%=${ote.ote79}) — ${ote.quality}. Wait for the retracement rather than chasing the raw breakout candle.`
    };
  }

  return {
    name, group: "Liquidity", enabled: true,
    threshold: requireGolden
      ? "Price must be in the golden pocket (62-79%, 70.5% center) of the last swing leg"
      : "Price must be in the OTE zone (62-79% retracement) of the last swing leg",
    actual: `%pos vs swing: ${ote.quality}, currentPrice=${ote.currentPrice}`,
    passed: true,
    path: "confirmed-ote",
    reason: `${bias} continuation setup on ${htf.tf}, price (${ote.currentPrice}) is in the ${ote.quality} of the last swing leg (high ${ote.swingHigh} / low ${ote.swingLow}) — entry timing validated, not just chasing the breakout candle.`
  };
}
export { filterFibOTE };

function filterHTFConflict(c, cfg) {
  const f = cfg.multiTimeframe?.rejectHTFConflict;
  if (!f?.enabled) return { name: "Daily Timeframe Alignment", group: "Multi-TF", enabled: false, passed: true, reason: "Filter disabled" };
  const threshold = f.conflictThreshold ?? -0.2;
  const daily = c.timeframes?.find(t => t.tf === "daily");
  if (!daily) return { name: "Daily Timeframe Alignment", group: "Multi-TF", enabled: true, passed: true, reason: "Daily timeframe not available — skipped" };
  const bias = c.bias;
  if (bias === "Neutral / Mixed") return { name: "Daily Timeframe Alignment", group: "Multi-TF", enabled: true, passed: true, reason: "Neutral signal — daily check not applicable" };
  // Conflict: Long signal but daily is bearish (negative score below threshold)
  const conflict = (bias === "Long" && daily.dirScore < threshold)
    || (bias === "Short" && daily.dirScore > -threshold);
  return {
    name: "Daily Timeframe Alignment",
    group: "Multi-TF",
    enabled: true,
    threshold: "Daily bias must not actively oppose the trade direction",
    // Same indicator-composite dirScore source as filterHTFBiasConflict above —
    // labeled distinctly from the HTF Top-Down Gate's swing-structure bias
    // so the two don't read as contradicting each other when they're
    // independent checks by design.
    actual: `Daily indicator-composite is ${daily.lean} (dirScore ${daily.dirScore}), signal is ${bias}`,
    passed: !conflict,
    reason: conflict
      ? `Daily indicator-composite is ${daily.lean} (${daily.dirScore}) while signal says ${bias} — trading against daily structure`
      : `Daily indicator-composite (${daily.lean}) supports or is neutral on the ${bias} signal`
  };
}

function filterMinAlignedTFs(c, cfg) {
  const f = cfg.multiTimeframe?.minimumAlignedTimeframes;
  if (!f?.enabled) return { name: "Aligned Timeframes", group: "Multi-TF", enabled: false, passed: true, reason: "Filter disabled" };
  const minCount = f.minimumCount ?? 2;
  const bias = c.bias;
  if (bias === "Neutral / Mixed") return { name: "Aligned Timeframes", group: "Multi-TF", enabled: true, passed: true, reason: "Neutral signal — alignment check not applicable" };
  const available = (c.timeframes || []).filter(t => !t.error);
  if (available.length < minCount) {
    return {
      name: "Aligned Timeframes",
      group: "Multi-TF",
      enabled: true,
      threshold: `≥ ${minCount} timeframes pointing ${bias}`,
      actual: `Only ${available.length} timeframe(s) fetched (single-TF mode) — need ${minCount} to even run this check`,
      passed: true,
      reason: `Only ${available.length} timeframe(s) available — cross-timeframe alignment can't be evaluated with one timeframe, skipped rather than failed`
    };
  }
  const aligned = available.filter(t => {
    if (t.error) return false;
    return bias === "Long" ? t.lean === "bullish" : t.lean === "bearish";
  });
  const passed = aligned.length >= minCount;
  return {
    name: "Aligned Timeframes",
    group: "Multi-TF",
    enabled: true,
    threshold: `≥ ${minCount} timeframes pointing ${bias}`,
    actual: `${aligned.length} of ${c.timeframes?.length || 0} timeframes are ${bias === "Long" ? "bullish" : "bearish"}: ${aligned.map(t => t.tf).join(", ") || "none"}`,
    passed,
    reason: passed
      ? `${aligned.length} timeframes confirm the ${bias} direction`
      : `Only ${aligned.length} timeframe(s) confirm ${bias} — need at least ${minCount}`
  };
}

function filterRiskReward(c, cfg, sizing, opts = {}) {
  const f = cfg.riskReward?.rejectPoorRR;
  if (!f?.enabled) return { name: "Risk / Reward", group: "Risk", enabled: false, passed: true, reason: "Filter disabled" };

  // Tiered the same way filterGlobalFloor tiers its score floor: higher-
  // confidence setups (TA-verified, trend-gate) have historically shown
  // higher win rates, so requiring the same flat R:R as a base setup throws
  // away +EV trades for no reason. Breakeven win rate at 2:1 is 33%; at
  // 1.5:1 it's 40% — the tiers below size the R:R floor to match the
  // confidence tier's actual win-rate profile, not a one-size-fits-all rule.
  const baseRR = f.minimumRR ?? 2.0;
  const taRR = f.taVerifiedRR ?? baseRR;
  const tgRR = f.trendGateRR ?? taRR;

  const { taVerified = false, trendGateApplied = false } = opts;
  const minRR = trendGateApplied ? tgRR : taVerified ? taRR : baseRR;
  const tierLabel = trendGateApplied ? `${tgRR} (trend-gate)` : taVerified ? `${taRR} (TA-verified)` : `${baseRR} (base)`;

  if (!sizing?.rr1) return { name: "Risk / Reward", group: "Risk", enabled: true, passed: true, reason: "Sizing not provided — R:R check skipped" };
  const rr = parseFloat(sizing.rr1);
  const passed = rr >= minRR;
  return {
    name: "Risk / Reward",
    group: "Risk",
    enabled: true,
    threshold: `R:R ≥ ${tierLabel}:1 at TP1`,
    actual: `R:R = ${rr.toFixed(1)}:1`,
    passed,
    reason: passed
      ? `R:R of ${rr.toFixed(1)}:1 meets the minimum ${tierLabel}:1`
      : `R:R of ${rr.toFixed(1)}:1 is below the minimum ${tierLabel}:1 — not worth the risk`
  };
}

function filterCorrelatedExposure(c, cfg, openPositions = []) {
  const f = cfg.portfolio?.rejectCorrelatedExposure;
  if (!f?.enabled || !openPositions.length) return { name: "Correlated Exposure", group: "Portfolio", enabled: f?.enabled ?? false, passed: true, reason: openPositions.length ? "Filter disabled" : "No open positions" };
  const groups = f.correlationGroups || [];
  const maxInGroup = f.maximumGroupPositions ?? 1;
  const symbol = c.symbol;
  for (const group of groups) {
    if (!group.includes(symbol)) continue;
    const existingInGroup = openPositions.filter(p => group.includes(p.symbol) && p.symbol !== symbol);
    if (existingInGroup.length >= maxInGroup) {
      return {
        name: "Correlated Exposure",
        group: "Portfolio",
        enabled: true,
        threshold: `Max ${maxInGroup} position(s) per correlation group`,
        actual: `Open: ${existingInGroup.map(p => p.symbol).join(", ")}`,
        passed: false,
        reason: `Already in ${existingInGroup.map(p => p.symbol).join(", ")} — adding ${symbol} doubles correlated USD exposure`
      };
    }
  }
  return { name: "Correlated Exposure", group: "Portfolio", enabled: true, passed: true, reason: "No conflicting correlated positions open" };
}

function filterMacroConflict(c, cfg, macro) {
  const f = cfg.macro?.rejectMacroConflict;
  if (!f?.enabled) return { name: "Macro Conflict", group: "Macro", enabled: false, passed: true, reason: "Filter disabled" };
  if (!macro) return { name: "Macro Conflict", group: "Macro", enabled: true, passed: true, reason: "No macro data available — skipped" };
  const targetClasses = f.assetClasses || ["Commodities", "Crypto"];
  // We don't know the asset class here directly — infer from symbol
  const commodities = ["XAU/USD", "XAG/USD", "XPT/USD", "XPD/USD", "WTI/USD"];
  const crypto = ["BTC/USD", "ETH/USD", "SOL/USD"];
  const isCommodity = commodities.includes(c.symbol);
  const isCrypto = crypto.includes(c.symbol);
  if (!isCommodity && !isCrypto) return { name: "Macro Conflict", group: "Macro", enabled: true, passed: true, reason: `${c.symbol} asset class not in macro conflict check list` };
  const firmDXY = macro.dxy != null && macro.dxy >= 104.5;
  // Prefer real (TIPS) yield when available — it's the more direct
  // opportunity-cost read for gold/commodities than nominal yield, and
  // can diverge from it (e.g. nominal flat, real falling on rising
  // breakeven inflation). Falls back to nominal if real yield is
  // unavailable (getMacroLegacy() returns null when the FRED fetch fails).
  const hiYield = macro.realYield != null ? macro.realYield >= 2.0 : (macro.yield != null && macro.yield >= 4.2);
  const strongUSD = firmDXY || hiYield;
  // Commodities and crypto are inverse to USD
  const macroBearish = strongUSD;
  const bias = c.bias;
  if (macroBearish && bias === "Long") {
    return {
      name: "Macro Conflict",
      group: "Macro",
      enabled: true,
      threshold: "Long on USD-inverse asset requires macro support",
      actual: `DXY ${macro.dxy ?? "n/a"}, US10Y ${macro.yield ?? "n/a"}%`,
      passed: false,
      reason: `Strong USD (DXY ${macro.dxy}, US10Y ${macro.yield}%) is macro headwind for ${c.symbol} Long`
    };
  }
  return {
    name: "Macro Conflict",
    group: "Macro",
    enabled: true,
    actual: `DXY ${macro.dxy ?? "n/a"}, US10Y ${macro.yield ?? "n/a"}%`,
    passed: true,
    reason: macroBearish
      ? `Macro headwind exists but signal is ${bias} — aligned with USD pressure`
      : `Macro is USD-neutral/weak — supports ${c.symbol} ${bias}`
  };
}

// ---- INSTITUTIONAL ALIGNMENT (fundamental: trade with the banks, not against them) ----
// Reads the CFTC Commitment of Traders COMMERCIAL positioning (bullion banks,
// major FX dealing desks — the hedgers, not the speculative crowd) via
// getCommercialBias() in _intel-aggregate.mjs, and flags trades that go
// against where that "smart money" is currently positioned. This is
// deliberately COT COMMERCIALS, not the Non-commercial/speculator read used
// elsewhere in the intel layer — commercials are the closest public proxy to
// "what the big banks are doing" and are the side classic COT contrarian
// analysis says to align with, not fade.
// opts.cot: output of fetchCOT() from _intel-aggregate.mjs, or null/undefined
// if not fetched — treated as "skip", not "fail", same as filterMacroConflict.
function filterInstitutionalAlignment(c, cfg, cot) {
  const f = cfg.institutional?.rejectAgainstCommercials;
  if (!f?.enabled) return { name: "Institutional Alignment", group: "Institutional", enabled: false, passed: true, reason: "Filter disabled" };
  if (!cot || cot.ok === false) return { name: "Institutional Alignment", group: "Institutional", enabled: true, passed: true, reason: "COT data unavailable this run — skipped (weekly data, non-fatal)" };

  const bias = c.bias;
  if (bias === "Neutral / Mixed") return { name: "Institutional Alignment", group: "Institutional", enabled: true, passed: true, reason: "Neutral signal — institutional check not applicable" };

  let commercial = null;
  try { commercial = getCommercialBias(cot, c.symbol); } catch { commercial = null; }

  if (!commercial || commercial.sentiment === "unknown") {
    return { name: "Institutional Alignment", group: "Institutional", enabled: true, passed: true, reason: `No COT commercial data mapped for ${c.symbol} — skipped` };
  }

  const minConfidence = f.minConfidence ?? 0.6;
  if (commercial.sentiment === "balanced" || commercial.confidence < minConfidence) {
    return {
      name: "Institutional Alignment",
      group: "Institutional",
      enabled: true,
      threshold: `Commercial (bank) positioning must not oppose trade direction at ≥ ${minConfidence} confidence`,
      actual: `Commercials ${commercial.sentiment} (${commercial.netPct > 0 ? "+" : ""}${commercial.netPct}%, confidence ${commercial.confidence})`,
      passed: true,
      reason: `Commercial positioning is balanced/low-confidence — no institutional edge either way`
    };
  }

  const banksLong = commercial.sentiment === "net-long";
  const conflict = (bias === "Long" && !banksLong) || (bias === "Short" && banksLong);
  return {
    name: "Institutional Alignment",
    group: "Institutional",
    enabled: true,
    threshold: `Commercial (bank) positioning must not oppose trade direction at ≥ ${minConfidence} confidence`,
    actual: `Commercials net-${banksLong ? "long" : "short"} ${c.symbol} (${commercial.netPct > 0 ? "+" : ""}${commercial.netPct}%, confidence ${commercial.confidence})`,
    passed: !conflict,
    reason: conflict
      ? `Trading ${bias} against commercial (bank) positioning, which is net-${banksLong ? "long" : "short"} at ${commercial.confidence} confidence — this is fighting the big money, not following it`
      : `Trading ${bias} WITH commercial (bank) positioning (net-${banksLong ? "long" : "short"}, confidence ${commercial.confidence}) — aligned with institutional flow`
  };
}

// ---- Anti-flip check (not a filter on the setup itself, but on the board) ----
export function shouldReplaceTopPick(newSetup, currentTopPick, cfg) {
  if (!currentTopPick) return { replace: true, reason: "No current top pick — new setup becomes top pick" };
  const minDelta = cfg?.antiFlip?.minimumScoreDelta ?? 8;
  if (!cfg?.antiFlip?.enabled) return { replace: true, reason: "Anti-flip disabled" };
  const delta = (newSetup.confluence?.score ?? 0) - (currentTopPick.confluence?.score ?? 0);
  if (delta >= minDelta) return { replace: true, reason: `New setup scores ${delta} points higher — replacing` };
  return {
    replace: false,
    reason: `New setup (${newSetup.confluence?.score}) is only ${delta} points above current pick (${currentTopPick.confluence?.score}) — keeping current pick to avoid churn`
  };
}

// ---- Main export ----
// confluenceResult: output of scoreConfluence() from _confluence.mjs
// opts.openPositions: array of { symbol } for open positions
// opts.macro: output of getMacro() from _scan-core.mjs
// opts.sizing: output of sizePosition() (optional, for R:R check)
export async function runFilters(confluenceResult, opts = {}) {
  const cfg = await loadConfig();
  if (cfg._error) {
    // FAIL CLOSED, not open. This is a risk-control layer — if it can't
    // read its own config, the correct behavior is to block the trade,
    // not wave it through. The previous version returned accepted: true
    // here, which meant a missing config file silently disabled every
    // safety check on a live-money trading system. Never do that again.
    return {
      accepted: false,
      fatal: "configError",
      dashboard: [],
      summary: `🚫 REJECTED — filter config not loaded (${cfg._error}); refusing to trade with safety checks unavailable`,
      configError: true,
      configErrorDetail: cfg._attempts || null,
      filterCount: { run: 0, passed: 0, failed: 0, disabled: 0 }
    };
  }

  const c = confluenceResult;
  const { openPositions = [], macro = null, sizing = null, taVerified = false, trendGateApplied = false } = opts;

  const results = [];
  let fatalReason = null; // set once if a fatal filter fails; doesn't stop the rest from running

  // Global floor runs first, but no longer short-circuits — every filter
  // below still runs and shows up in the dashboard/email. The floor still
  // decides accept/reject (it's marked fatal), it just doesn't hide the
  // other 10 filter results from view anymore.
  const floor = filterGlobalFloor(c, cfg, { taVerified, trendGateApplied });
  if (floor) {
    results.push(floor);
    if (floor.fatal && !floor.passed) fatalReason = { code: "globalFloor", reason: floor.reason };
  }

  // ---- DIRECTION CONFLICT (advisory: contrarian setup vs raw indicators) ----
  // c.bias is now always the direction actually being traded (see
  // scoreConfluence's expectedDirection param). c.naturalBias is what the
  // raw multi-timeframe votes independently favor. When they disagree this
  // is a contrarian trade (e.g. a premium short taken against an uptrend) —
  // not necessarily wrong, but it must be visible on the dashboard rather
  // than silently reported as if the indicators agreed with the trade.
  if (c.directionConflict) {
    results.push({
      name: "Direction Conflict",
      group: "Signal",
      enabled: true,
      passed: false,
      fatal: false,
      actual: `Trade: ${c.bias} · Indicators favor: ${c.naturalBias}`,
      reason: `Contrarian setup — indicators favor ${c.naturalBias} but this is a ${c.bias} trade. Not automatically invalid, but confirm this is intentional before acting.`
    });
  }

  // ---- POSITION CONTEXT (institutional: never resurface a live trade) ----
  const existingPos = openPositions.find(p => p.symbol === c.symbol);
  if (existingPos) {
    const sameDir = existingPos.direction === c.bias;
    results.push({
      name: "Position Context",
      group: "Portfolio",
      enabled: true,
      passed: false,
      fatal: sameDir, // fatal if same direction (duplicate), non-fatal if opposite (flip signal)
      actual: `${existingPos.direction} since ${existingPos.openedAt || "unknown"}`,
      reason: sameDir
        ? `Already ${existingPos.direction} ${c.symbol} at ${existingPos.entry} — suppressing duplicate signal. Close or manage existing position first.`
        : `Opposite signal: currently ${existingPos.direction} ${c.symbol}. New ${c.bias} signal detected — potential flip. Review existing position before acting.`,
      existingPosition: existingPos,
      flipSignal: !sameDir
    });
    if (sameDir && !fatalReason) {
      fatalReason = { code: "positionContext", reason: `Already ${existingPos.direction} ${c.symbol}. Signal suppressed.` };
    }
  }

  // ---- HTF TOP-DOWN GATE (institutional: daily must confirm entry direction) ----
  const htfTopDown = c.orderFlow?.htfTopDown;
  if (htfTopDown) {
    const longSignal = c.bias === "Long";
    const shortSignal = c.bias === "Short";
    const htfGateFail = (longSignal && !htfTopDown.longValid) || (shortSignal && !htfTopDown.shortValid);
    results.push({
      name: "HTF Top-Down Gate",
      group: "Top-Down",
      enabled: true,
      passed: !htfGateFail,
      // Labeled "swing structure" (not just "Daily") because this gate reads
      // htfTopDown.biasMap — pure HH/HL vs LH/LL swing classification from
      // _ta.mjs — a DIFFERENT signal than the indicator-composite dirScore
      // that "Daily/4H Bias Conflict" and "Daily Timeframe Alignment" use
      // below. The two can legitimately disagree (e.g. swing structure
      // bearish while the weighted indicator vote is flat) — the label
      // makes clear they're not measuring the same thing.
      actual: `Daily swing structure: ${htfTopDown.biasMap?.daily || "?"}, 4H swing structure: ${htfTopDown.biasMap?.h4 || "?"}`,
      reason: htfGateFail
        ? `${c.bias} entry invalid: Daily swing structure is ${htfTopDown.biasMap?.daily} — must see daily ${longSignal ? "bullish" : "bearish"} structure before ${c.bias} entry. ${htfTopDown.note}`
        : `HTF gate passed: ${htfTopDown.note}`
    });
  }

  // Run remaining filters
  results.push(filterHTFBiasConflict(c, cfg));
  results.push(filterADX(c, cfg));
  results.push(filterVolume(c, cfg));
  results.push(filterPremiumDiscountV2(c, cfg));
  results.push(filterFibOTE(c, cfg));
  results.push(filterHTFConflict(c, cfg));
  results.push(filterMinAlignedTFs(c, cfg));
  results.push(filterRiskReward(c, cfg, sizing, { taVerified, trendGateApplied }));
  results.push(filterCorrelatedExposure(c, cfg, openPositions));
  results.push(filterMacroConflict(c, cfg, macro));
  results.push(filterInstitutionalAlignment(c, cfg, opts.cot ?? null));

  // Display order: institutional-edge checklist order, not push order above.
  const orderedResults = sortByGatePriority(results);

  const enabled = orderedResults.filter(r => r.enabled !== false);
  const failed  = enabled.filter(r => !r.passed);
  const passed  = enabled.filter(r => r.passed);
  const disabled = orderedResults.filter(r => r.enabled === false);

  // ---- HARD vs SOFT gates ----
  // Not every filter failure should veto a trade. Requiring all 11 checks to
  // pass means near-perfect setups never clear, even when the things that
  // actually invalidate a trade (wrong zone, wrong HTF bias, bad R:R, no
  // score, duplicate position) are fine. Only HARD_GATES below can flip
  // accepted to false. Everything else still shows in the dashboard and
  // still costs grade points (see gradeFromFilterVerdict) but is advisory —
  // it informs you the setup isn't pristine, it doesn't block it.
  //
  // filterMode (tradeFilters.json, top-level) switches this behavior:
  //   "hard-gates" (default if unset) — only HARD_GATE_NAMES can reject.
  //   "all-filters" — every enabled filter must pass (the pre-2026-06-29
  //   model), EXCEPT names in ADVISORY_ONLY_NAMES (see bugfix note below).
  //   Backtest evidence (XAU/USD, 800 bars, pre-Institutional-Alignment):
  //   all-filters produced fewer but meaningfully higher-quality trades
  //   (30 trades/60% win/avgR 0.84/PF 3.3) than hard-gates-only
  //   (193/42.5%/0.29/1.52) — trades setup volume for setup quality.
  //   CAVEAT [2026-07-02]: that 30-trade number was measured before
  //   "Institutional Alignment" (COT commercial gate) existed, so with this
  //   filter enabled, all-filters mode now has 12 potential hard gates
  //   instead of 11 — re-run the backtest before trusting the exact figures
  //   for this exact config. Config-only switch, no redeploy of logic.
  const filterMode = cfg.filterMode === "all-filters" ? "all-filters" : "hard-gates";
  // BUGFIX [2026-07-02]: "all-filters" used to build HARD_GATES from every
  // enabled result name, which silently swept up advisory/diagnostic entries
  // like "Direction Conflict" into the hard-gate set the moment they fired —
  // turning a contrarian-trade FLAG into an outright rejection, something no
  // backtest of this mode ever accounted for since that entry isn't in
  // tradeFilters.json and can't be toggled off. ADVISORY_ONLY_NAMES is
  // excluded from HARD_GATES in both modes, not just all-filters, so this
  // can't regress the same way for any future advisory-only entries added later.
  const HARD_GATES = filterMode === "all-filters"
    ? new Set(enabled.map(r => r.name).filter(n => !ADVISORY_ONLY_NAMES.has(n)))
    : HARD_GATE_NAMES;
  const failedHard = failed.filter(r => HARD_GATES.has(r.name) && !ADVISORY_ONLY_NAMES.has(r.name));
  const failedSoft = failed.filter(r => !HARD_GATES.has(r.name));
  const accepted = failedHard.length === 0;

  let summary;
  if (fatalReason) {
    summary = `🚫 REJECTED — ${fatalReason.reason}`;
  } else if (accepted && failedSoft.length === 0) {
    summary = `✅ ACCEPTED — ${passed.length}/${enabled.length} filters passed · ${c.symbol} ${c.bias} ${c.score}/100 ${c.actionability.toUpperCase()}`;
  } else if (accepted) {
    const softReasons = failedSoft.map(f => f.name).join(", ");
    summary = `✅ ACCEPTED (advisory flags: ${softReasons}) — ${passed.length}/${enabled.length} filters passed · ${c.symbol} ${c.bias} ${c.score}/100 ${c.actionability.toUpperCase()}`;
  } else {
    const reasons = failedHard.map(f => f.name).join(", ");
    summary = `🚫 REJECTED — Failed: ${reasons} (${failedHard.length} hard gate${failedHard.length === 1 ? "" : "s"} of ${failed.length} total checks failed)`;
  }

  return {
    accepted: accepted && !fatalReason,
    fatal: fatalReason?.code,
    dashboard: orderedResults,
    summary,
    filterCount: {
      run: enabled.length,
      passed: passed.length,
      failed: failed.length,
      disabled: disabled.length
    }
  };
}

// ---- HTML dashboard for email digests ----
export function fmtFilterDashboard(verdict) {
  if (!verdict) return "";
  const { dashboard, summary, filterCount, accepted } = verdict;
  const headerColor = accepted ? "#34d399" : "#f87171";
  const rows = (dashboard || []).map(f => {
    if (f.enabled === false) {
      return `<tr style="opacity:0.4">
        <td style="padding:3px 8px;color:#566070">⬜</td>
        <td style="padding:3px 8px;color:#566070">${f.group}</td>
        <td style="padding:3px 8px;color:#566070">${f.name}</td>
        <td style="padding:3px 8px;color:#566070" colspan="2">disabled</td>
      </tr>`;
    }
    const icon = f.passed ? "✅" : "🚫";
    const color = f.passed ? "#34d399" : "#f87171";
    return `<tr>
      <td style="padding:3px 8px">${icon}</td>
      <td style="padding:3px 8px;color:#7c8fa3;font-size:11px">${f.group}</td>
      <td style="padding:3px 8px;color:#c5cfdd">${f.name}</td>
      <td style="padding:3px 8px;color:#7c8fa3;font-size:11px">${f.threshold || "—"}</td>
      <td style="padding:3px 8px;color:${color};font-size:11px">${f.reason}</td>
    </tr>`;
  }).join("");

  return `
  <div style="border:1px solid #2a2a42;border-left:4px solid ${headerColor};border-radius:8px;padding:12px;margin:8px 0;background:#0f0f1a">
    <div style="font-weight:700;color:${headerColor};font-size:13px;margin-bottom:8px">${summary}</div>
    <div style="font-size:11px;color:#566070;margin-bottom:6px">
      ${filterCount?.run ?? 0} filters active · ${filterCount?.passed ?? 0} passed · ${filterCount?.failed ?? 0} failed · ${filterCount?.disabled ?? 0} disabled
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
  </div>`;
}

// ---- Plain text version for logs / Slack ----
export function fmtFilterLog(verdict) {
  if (!verdict) return "";
  const lines = [`Filter Verdict: ${verdict.summary}`];
  for (const f of verdict.dashboard || []) {
    if (f.enabled === false) { lines.push(`  [ OFF ] ${f.name}`); continue; }
    lines.push(`  [${f.passed ? "PASS" : "FAIL"}] ${f.name}: ${f.reason}`);
  }
  return lines.join("\n");
}


// ============================================================
// GRADE CONTRIBUTION FROM FILTERS
// Converts the filter verdict into a letter grade that reflects
// trade quality as measured by the full filter stack — not just
// the TA score from the quick scan.
//
// Logic:
//   - Start from the scan's raw score (0–10 scale equivalent)
//   - Apply a penalty per failed filter, weighted by severity
//   - Map the adjusted score to a grade letter
//   - Fatal failures (globalFloor, positionContext) immediately
//     assign grade "F" (never auto-execute)
//
// Returns:
//   {
//     filterGrade: "A+" | "A" | "B+" | "B" | "C" | "F",
//     adjustedScore: number,   // score after filter penalties
//     penalties: [],           // list of applied deductions
//     upgrades: [],            // list of bonuses for clean passes
//     summary: string
//   }
// ============================================================

// ---- Grade scoring constants ----
// These are FALLBACK defaults only. The live values are read from
// tradeFilters.json → cfg.grading at runtime via loadConfig().
// Edit tradeFilters.json to tune weights/bonuses/thresholds without
// a code redeploy. These constants exist so the function still works
// if the grading section is absent from the config (older config files).

const DEFAULT_FILTER_WEIGHTS = {
  "Minimum Score Floor":       { weight: 99, fatal: true  },
  "Position Context":          { weight: 99, fatal: true  },
  "HTF Top-Down Gate":         { weight: 3,  fatal: false },
  "Daily/4H Bias Conflict":    { weight: 3,  fatal: false },
  "Daily Timeframe Alignment": { weight: 3,  fatal: false },
  "Premium/Discount Zone":     { weight: 3,  fatal: false },
  "Institutional Alignment":  { weight: 3,  fatal: false },
  "Aligned Timeframes":        { weight: 2,  fatal: false },
  "ADX Minimum":               { weight: 2,  fatal: false },
  "Risk / Reward":             { weight: 2,  fatal: false },
  "Macro Conflict":            { weight: 2,  fatal: false },
  "Volume Participation":      { weight: 1,  fatal: false },
  "Correlated Exposure":       { weight: 1,  fatal: false },
};

const DEFAULT_GROUP_BONUSES = {
  "Structure": { bonus: 1, label: "All structure filters clean" },
  "Top-Down":  { bonus: 1, label: "HTF top-down gate passed"   },
  "Multi-TF":  { bonus: 1, label: "Full multi-TF alignment"    },
  "Macro":     { bonus: 1, label: "Macro supports direction"    },
  "Institutional": { bonus: 1, label: "Trading with bank/commercial flow" },
};

const DEFAULT_GRADE_THRESHOLDS = [
  { min: 11, grade: "A+" },
  { min: 8,  grade: "A"  },
  { min: 5,  grade: "B+" },
  { min: 2,  grade: "B"  },
  { min: 0,  grade: "C"  },
];

// Build runtime lookups from tradeFilters.json cfg.grading, falling back
// to the defaults above if the section is missing or a key is absent.
function resolveGradingConfig(cfg) {
  const g = cfg?.grading;

  // Filter weights — merge config over defaults so new filters added to
  // code but not yet in the JSON still get a sensible fallback weight.
  const weights = { ...DEFAULT_FILTER_WEIGHTS };
  if (g?.filterWeights) {
    for (const [name, entry] of Object.entries(g.filterWeights)) {
      if (name.startsWith("_")) continue; // skip comment keys
      weights[name] = {
        weight: entry.weight ?? 1,
        fatal:  entry.fatal  ?? false
      };
    }
  }

  // Group bonuses — config fully overrides defaults if present
  const groupBonuses = g?.groupBonuses
    ? Object.fromEntries(
        Object.entries(g.groupBonuses)
          .filter(([k]) => !k.startsWith("_"))
          .map(([k, v]) => [k, { bonus: v.bonus ?? 0, label: v.label ?? k }])
      )
    : { ...DEFAULT_GROUP_BONUSES };

  // Grade thresholds — build sorted array from config object, or use defaults
  let thresholds = DEFAULT_GRADE_THRESHOLDS;
  if (g?.gradeThresholds) {
    const entries = Object.entries(g.gradeThresholds)
      .filter(([k]) => !k.startsWith("_"))
      .map(([, v]) => ({ min: v.minScore ?? 0, grade: v.grade }))
      .filter(t => t.grade);
    if (entries.length) {
      thresholds = entries.sort((a, b) => b.min - a.min); // highest first
    }
  }

  return { weights, groupBonuses, thresholds };
}

export async function gradeFromFilterVerdict(verdict, baseScanScore = 0) {
  if (!verdict) {
    return { filterGrade: "C", adjustedScore: baseScanScore, penalties: [], upgrades: [], summary: "No verdict — defaulting to C" };
  }

  // Fatal check first — config error or position already open
  if (verdict.fatal === "configError" || verdict.fatal === "positionContext" || verdict.fatal === "globalFloor") {
    return {
      filterGrade: "F",
      adjustedScore: 0,
      penalties: [{ name: verdict.fatal, deduction: 99, reason: verdict.summary }],
      upgrades: [],
      summary: `F — fatal filter: ${verdict.fatal}`
    };
  }

  // Load grading config from tradeFilters.json (same loadConfig() used by runFilters).
  // Falls back gracefully to defaults if the grading section is absent.
  const cfg = await loadConfig();
  const { weights, groupBonuses, thresholds } = resolveGradingConfig(cfg);

  const dashboard = verdict.dashboard || [];
  const penalties = [];
  const upgrades  = [];
  let score = Number(baseScanScore) || 0;

  // Apply per-filter penalties for failures
  for (const f of dashboard) {
    if (f.enabled === false) continue;
    if (f.passed) continue;
    const w = weights[f.name];
    const deduction = w?.weight ?? 1; // default 1pt for any filter not in the weight map
    if (deduction >= 99 || w?.fatal) {
      // Fatal filter failed — collapse to F immediately
      return {
        filterGrade: "F",
        adjustedScore: 0,
        penalties: [{ name: f.name, deduction, reason: f.reason }],
        upgrades: [],
        summary: `F — fatal filter failed: ${f.name}`
      };
    }
    score -= deduction;
    penalties.push({ name: f.name, deduction, reason: f.reason });
  }

  // Apply group bonuses where ALL enabled filters in a group passed
  const groupResults = {};
  for (const f of dashboard) {
    if (f.enabled === false) continue;
    const g = f.group;
    if (!g) continue;
    if (!groupResults[g]) groupResults[g] = { allPassed: true, anyEnabled: false };
    groupResults[g].anyEnabled = true;
    if (!f.passed) groupResults[g].allPassed = false;
  }

  for (const [group, bonusCfg] of Object.entries(groupBonuses)) {
    const gr = groupResults[group];
    if (gr?.anyEnabled && gr?.allPassed) {
      score += bonusCfg.bonus;
      upgrades.push({ group, bonus: bonusCfg.bonus, label: bonusCfg.label });
    }
  }

  // Clamp to 0 minimum
  score = Math.max(0, score);

  // Map to grade letter using config-driven thresholds (sorted highest-first)
  const letterEntry = thresholds.find(t => score >= t.min);
  const filterGrade = letterEntry?.grade ?? "C";

  const penaltySummary = penalties.length
    ? `${penalties.length} filter(s) failed (-${penalties.reduce((a, p) => a + p.deduction, 0)} pts): ${penalties.map(p => p.name).join(", ")}`
    : "All filters passed";

  const upgradeSummary = upgrades.length
    ? ` · Bonuses: +${upgrades.reduce((a, u) => a + u.bonus, 0)} pts`
    : "";

  return {
    filterGrade,
    adjustedScore: score,
    penalties,
    upgrades,
    summary: `${filterGrade} (filter-adjusted ${score} pts) — ${penaltySummary}${upgradeSummary}`
  };
}

// ============================================================
// EFFECTIVE GRADE RESOLVER
// Merges the scan grade with the filter-adjusted grade.
// The lower (more conservative) of the two always wins.
// A setup can never be promoted above its scan grade by filters —
// filters can only penalise or confirm, not inflate.
//
// Returns the effective grade string and reasoning.
// ============================================================

const GRADE_RANK_MAP = { "A+": 5, "A": 4, "B+": 3, "B": 2, "C": 1, "F": 0 };

export function resolveEffectiveGrade(scanGrade, filterGrade) {
  const scanRank   = GRADE_RANK_MAP[scanGrade]   ?? 1;
  const filterRank = GRADE_RANK_MAP[filterGrade] ?? 1;

  if (filterRank <= scanRank) {
    // Filters downgraded (or matched) the scan grade — filter wins
    return {
      effectiveGrade: filterGrade,
      source: filterRank < scanRank ? "filter-downgraded" : "filter-confirmed",
      reason: filterRank < scanRank
        ? `Scan said ${scanGrade} but filters reduced to ${filterGrade}`
        : `Scan grade ${scanGrade} confirmed by filters`
    };
  } else {
    // Filters would upgrade — scan grade wins (conservative)
    return {
      effectiveGrade: scanGrade,
      source: "scan-capped",
      reason: `Filters suggest ${filterGrade} but capped at scan grade ${scanGrade}`
    };
  }
}
