// ============================================================
// KIH Confluence Scorer
// Turns the per-timeframe technical readings from _ta.mjs (RSI, MACD,
// ADX, structure, dealing range, breakout/retest, ORB, candle patterns,
// volume) into ONE number: a 0-100 confluence score + directional bias +
// an actionability verdict (go / wait / avoid / no-trigger).
//
// This is deterministic math over data _ta.mjs already measured from real
// candles — no inference, no AI judgment call. It answers "how aligned are
// the timeframes, and is there an actual trigger" instead of making you
// read 5 timeframes x 15 fields by hand.
//
// Design:
//   1. Each timeframe casts directional "votes" from its indicators
//      (e.g. uptrend = +1, MACD bullish = +1, RSI divergence = -1.5x weight).
//   2. Votes are averaged into a per-timeframe dirScore in [-1, 1], scaled
//      by a confidence multiplier from ADX regime + volume participation.
//   3. Timeframes are combined using a higher-timeframe-first weighting
//      (daily counts more than 5min). Disagreement between timeframes
//      cancels out naturally in the weighted average — that IS the
//      confluence check, no separate "agreement bonus" needed.
//   4. Breakout/Retest + Opening Range states set the actionability flag:
//      only a CONFIRMED retest-hold or ORB break earns "go"; a break with
//      no retest yet, or a whipsaw, is flagged so you don't mistake
//      direction for timing.
// ============================================================

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

// Higher timeframe = more weight. Keys match _ta.mjs TF_SPEC keys.
const TF_WEIGHTS = { daily: 5, h4: 4, h1: 3, m30: 2, m15: 1.5, m5: 1, m1: 0.5 };
const TF_ORDER = Object.keys(TF_WEIGHTS);

const BULL_PATTERNS = new Set(["bullish engulfing", "hammer / bullish pin", "morning star (bullish reversal)"]);
const BEAR_PATTERNS = new Set(["bearish engulfing", "shooting star / bearish pin", "evening star (bearish reversal)"]);

// ---- Score one timeframe's indicator set into a dirScore + confidence ----
function scoreTimeframe(t) {
  const votes = []; // {label, dir: -1..1, weight}
  let actionability = "no-trigger";
  let actionNote = null;

  // Market structure trend
  if (t.structure?.trend?.startsWith("uptrend")) votes.push({ label: "Structure: uptrend (HH/HL)", dir: 1, weight: 1.5 });
  else if (t.structure?.trend?.startsWith("downtrend")) votes.push({ label: "Structure: downtrend (LH/LL)", dir: -1, weight: 1.5 });

  // Break of structure
  if (t.structure?.event === "BOS up (broke swing high)") votes.push({ label: "BOS up", dir: 1, weight: 1.2 });
  else if (t.structure?.event === "BOS down (broke swing low)") votes.push({ label: "BOS down", dir: -1, weight: 1.2 });

  // MACD cross
  if (t.macd) votes.push({ label: `MACD ${t.macd.cross}`, dir: t.macd.cross === "bullish" ? 1 : -1, weight: 1 });

  // RSI as a continuous lean around 50, only counted once it's meaningfully off-center
  if (t.rsi != null) {
    const d = clamp((t.rsi - 50) / 25, -1, 1);
    if (Math.abs(d) > 0.05) votes.push({ label: `RSI ${t.rsi}`, dir: d, weight: 1 });
  }

  // RSI divergence — a reversal warning, weighted heavier than plain RSI
  if (t.rsiDivergence && t.rsiDivergence !== "none") {
    const bearish = t.rsiDivergence.startsWith("bearish");
    votes.push({ label: `RSI divergence: ${t.rsiDivergence}`, dir: bearish ? -1 : 1, weight: 1.5 });
  }

  // Bollinger position (momentum-following read, not mean-reversion)
  if (t.bollinger) {
    const p = t.bollinger.position;
    if (p === "above upper") votes.push({ label: "Bollinger: above upper band", dir: 0.6, weight: 0.5 });
    else if (p === "near upper") votes.push({ label: "Bollinger: near upper band", dir: 0.35, weight: 0.4 });
    else if (p === "below lower") votes.push({ label: "Bollinger: below lower band", dir: -0.6, weight: 0.5 });
    else if (p === "near lower") votes.push({ label: "Bollinger: near lower band", dir: -0.35, weight: 0.4 });
  }

  // Dealing range premium/discount
  if (t.dealingRange?.zone?.startsWith("discount")) votes.push({ label: "Dealing range: discount", dir: 1, weight: 1 });
  else if (t.dealingRange?.zone?.startsWith("premium")) votes.push({ label: "Dealing range: premium", dir: -1, weight: 1 });

  // ADX: +DI/-DI lean scaled by trend strength, PLUS a confidence multiplier
  // (trend signals are unreliable when ADX says there's no trend).
  let adxConfidenceMult = 1;
  if (t.adx) {
    const strength = clamp(t.adx.adx / 40, 0, 1); // 0 at ADX 0, 1 at ADX>=40
    const total = t.adx.plusDI + t.adx.minusDI;
    const diDir = total > 0 ? (t.adx.plusDI - t.adx.minusDI) / total : 0;
    if (strength > 0.1) votes.push({ label: `ADX ${t.adx.adx} (${t.adx.regime})`, dir: clamp(diDir, -1, 1), weight: 1 * strength });
    adxConfidenceMult = t.adx.regime === "no-trend" ? 0.6
      : t.adx.regime === "developing" ? 0.85
      : t.adx.regime === "trending" ? 1.05
      : 1.2; // strong-trend
  }

  // Candle patterns (small weight each, factual not predictive)
  for (const p of (t.candlePatterns || [])) {
    if (BULL_PATTERNS.has(p)) votes.push({ label: `Candle: ${p}`, dir: 1, weight: 0.6 });
    else if (BEAR_PATTERNS.has(p)) votes.push({ label: `Candle: ${p}`, dir: -1, weight: 0.6 });
  }

  // Breakout/Retest — the entry-trigger signal. Only a confirmed hold = "go".
  if (t.breakoutRetest?.state) {
    const s = t.breakoutRetest.state;
    const dir = t.breakoutRetest.direction === "Short" ? -1 : t.breakoutRetest.direction === "Long" ? 1 : 0;
    if (s.startsWith("retest-held")) {
      votes.push({ label: `Breakout/Retest: ${s}`, dir, weight: 2 });
      actionability = "go";
      actionNote = `${t.breakoutRetest.direction} retest-hold confirmed at ${t.breakoutRetest.level}`;
    } else if (s.startsWith("retesting")) {
      votes.push({ label: `Breakout/Retest: ${s}`, dir: dir * 0.3, weight: 0.5 });
      actionability = "wait";
      actionNote = `Watching retest of ${t.breakoutRetest.level} — not held yet`;
    } else if (s.startsWith("broken-no-retest")) {
      votes.push({ label: `Breakout/Retest: ${s}`, dir: dir * 0.3, weight: 0.4 });
      actionability = "wait";
      actionNote = `Broke ${t.breakoutRetest.level}, no retest yet`;
    }
  }

  // Opening Range Breakout — 5m/15m only
  if (t.openingRange?.state) {
    const s = t.openingRange.state;
    if (s.startsWith("broke-above")) votes.push({ label: "ORB: broke above (Long)", dir: 1, weight: 1.3 });
    else if (s.startsWith("broke-below")) votes.push({ label: "ORB: broke below (Short)", dir: -1, weight: 1.3 });
    else if (s.includes("whipsaw")) { actionability = "avoid"; actionNote = "ORB whipsawed both sides — stand aside"; }
  }

  // Volume participation — confidence multiplier only, not a direction vote.
  const volConfidenceMult = t.volume ? (t.volume.state === "high" ? 1.15 : t.volume.state === "low" ? 0.75 : 1) : 1;

  if (!votes.length) return { dirScore: 0, confidence: 0, votes: [], actionability, actionNote };

  const weightSum = votes.reduce((a, v) => a + v.weight, 0);
  const dirScore = clamp(votes.reduce((a, v) => a + v.dir * v.weight, 0) / weightSum, -1, 1);
  const confidence = clamp(adxConfidenceMult * volConfidenceMult, 0.4, 1.4);

  return { dirScore, confidence, votes, actionability, actionNote };
}

// Priority for combining per-timeframe actionability flags: avoid > go > wait > no-trigger.
function combineActionability(current, incoming) {
  if (current === "avoid" || incoming === "no-trigger") return current;
  if (incoming === "avoid") return "avoid";
  if (current === "go") return current === "avoid" ? current : current; // go stays unless avoid
  if (incoming === "go") return "go";
  if (incoming === "wait" && current !== "go") return "wait";
  return current;
}

// ---- Main export: score one symbol's full multi-timeframe analysis ----
// `analysis` is the output of analyzeSymbol() from _ta.mjs:
//   { symbol, price, timeframes: { daily, h4, h1, m30, m15, m5, m1 } }
export function scoreConfluence(analysis, expectedDirection = null) {
  if (!analysis || !analysis.timeframes) return null;

  const breakdown = [];
  let weightedDirSum = 0, weightedWeightSum = 0;
  let actionability = "no-trigger";
  const actionDetails = [];

  for (const key of Object.keys(analysis.timeframes)) {
    const t = analysis.timeframes[key];
    if (!t || t.error) { breakdown.push({ tf: key, label: t?.label || key, error: t?.error || "no data" }); continue; }

    const r = scoreTimeframe(t);
    const tfWeight = TF_WEIGHTS[key] ?? 1;
    const hasVotes = r.votes.length > 0;
    const effectiveWeight = hasVotes ? tfWeight * r.confidence : 0;

    weightedDirSum += r.dirScore * effectiveWeight;
    weightedWeightSum += effectiveWeight;

    const topReasons = [...r.votes]
      .sort((a, b) => Math.abs(b.dir * b.weight) - Math.abs(a.dir * a.weight))
      .slice(0, 3)
      .map(v => v.label);

    breakdown.push({
      tf: key,
      label: t.label,
      dirScore: +r.dirScore.toFixed(2),
      confidence: +(r.confidence || 0).toFixed(2),
      weight: tfWeight,
      effectiveWeight: +effectiveWeight.toFixed(2),
      lean: r.dirScore > 0.15 ? "bullish" : r.dirScore < -0.15 ? "bearish" : "flat",
      actionability: r.actionability,
      actionNote: r.actionNote,
      topReasons,
      // Raw indicator objects passed through so _filters.mjs can gate on them
      // directly without regex-parsing topReasons strings (which fail whenever
      // a higher-weight vote crowds ADX/volume out of the top-3 slot).
      adx: t.adx || null,
      volume: t.volume || null,
      dealingRange: t.dealingRange || null,
      // Forwarded so filterPremiumDiscountV2 (A/B candidate, _filters.mjs)
      // can read %B directly — without this, htf.bollinger is always
      // undefined here and the V2 gate silently no-ops on every call.
      bollinger: t.bollinger || null,
      // Raw sweep/MSS objects so _filters.mjs can require confirmation
      // (sweep or MSS/CHoCH in trade direction) rather than gating on
      // static zone location alone. See filterPremiumDiscount.
      liquiditySweeps: t.liquiditySweeps || null,
      mss: t.mss || null,
      // EMA stack, already computed for free in timeframeReport — forwarded
      // so filterPremiumDiscount can check macro trend (EMA50 vs EMA200)
      // rather than relying solely on the lagging swing-based `structure`
      // label, which mislabeled sustained index uptrends (NAS100/US30) as
      // "ranging" often enough to let counter-trend premium-shorts through.
      ema20: t.ema20 ?? null,
      ema50: t.ema50 ?? null,
      ema200: t.ema200 ?? null,
      // Forwarded [2026-07-03] so filterFibOTE (_filters.mjs) can read the
      // Fibonacci OTE zone directly. Without this, htf.ote is always
      // undefined here — same class of bug the bollinger/ema forwarding
      // comments above already document for this object: computed once in
      // timeframeReport() but silently dropped unless explicitly whitelisted
      // into this breakdown entry.
      ote: t.ote || null,
    });

    if (r.actionNote) actionDetails.push({ tf: key, label: t.label, actionability: r.actionability, note: r.actionNote });
    actionability = combineActionability(actionability, r.actionability);
  }

  const weightedDirection = weightedWeightSum > 0 ? weightedDirSum / weightedWeightSum : 0;
  const naturalBias = weightedDirection > 0.15 ? "Long" : weightedDirection < -0.15 ? "Short" : "Neutral / Mixed";

  // If the caller is validating a trade direction that's already been chosen
  // (e.g. a contrarian premium/discount short taken against the prevailing
  // trend), score and gate THAT direction — don't silently substitute
  // whatever direction the raw indicator votes happen to favor. Without
  // this, a Short setup could get scored/graded — and every downstream
  // filter (premium/discount zone, HTF alignment, duplicate-position check)
  // could get gated — as if it were the opposite Long trade, since nothing
  // downstream cross-checks `bias` against the setup's real direction.
  const directionForced = expectedDirection === "Long" || expectedDirection === "Short";
  const bias = directionForced ? expectedDirection : naturalBias;
  const directionConflict = directionForced && naturalBias !== "Neutral / Mixed" && naturalBias !== bias;

  // Score = strength of alignment WITH the reported bias, not just raw
  // magnitude of directional conviction. If the trade direction is forced
  // and opposes what the indicators actually show, alignment goes negative
  // and clamps to 0 — correctly reporting "no support" instead of
  // borrowing the (opposite-direction) conviction's magnitude.
  const alignment = bias === "Long" ? weightedDirection
    : bias === "Short" ? -weightedDirection
    : Math.abs(weightedDirection);
  let score = Math.round(clamp(alignment * 100, 0, 100));

  breakdown.sort((a, b) => TF_ORDER.indexOf(a.tf) - TF_ORDER.indexOf(b.tf));

  const topReasons = [];
  for (const b of breakdown) {
    if (b.error) continue;
    for (const reason of (b.topReasons || [])) topReasons.push(`${b.label}: ${reason}`);
  }

  // ---- ORDER-FLOW SIGNAL SCORING (additive bonus on top of base score) ----
  // Each institutional concept that fires adds to the raw score and annotates the output.
  const orderFlowSignals = [];
  const orderFlowBonus = { total: 0, detail: [] };

  const htfRaw = analysis.htfTopDown;

  // ---- Reconcile daily/4H bias source for the top-down gate ----
  // htfRaw.biasMap (built in _ta.mjs) classifies daily/4H purely from swing
  // structure (structure.trend: HH/HL vs LH/LL), while `breakdown` above
  // classifies the same timeframes from the weighted indicator dirScore
  // (EMA stack, ADX, volume, BOS, etc.) — the same source already preferred
  // over raw structure just above (see the EMA-stack comment on structure
  // mislabeling sustained trends as "ranging"). Three downstream filters —
  // HTF Top-Down Gate, Daily/4H Bias Conflict, Daily Timeframe Alignment —
  // all present themselves as reading "daily bias", but only the latter two
  // used dirScore/lean; the gate used structure. That let the same scan
  // report contradictory daily readings across filters. Standardizing the
  // gate on dirScore/lean here fixes that at the source. Only daily/h4 are
  // overridden — the deeper h1/m15/m5 drill-down and `aligned`/`note` are
  // left on structure since they weren't part of the reported conflict.
  let htf = htfRaw;
  if (htfRaw) {
    const dirScoreBias = (lean) => lean === "bullish" ? "bullish" : lean === "bearish" ? "bearish" : "ranging";
    const dailyTF = breakdown.find(b => b.tf === "daily" && !b.error);
    const h4TF = breakdown.find(b => b.tf === "h4" && !b.error);
    const dailyBias = dailyTF ? dirScoreBias(dailyTF.lean) : (htfRaw.biasMap?.daily || "unknown");
    const h4Bias = h4TF ? dirScoreBias(h4TF.lean) : (htfRaw.biasMap?.h4 || "unknown");
    htf = {
      ...htfRaw,
      biasMap: { ...htfRaw.biasMap, daily: dailyBias, h4: h4Bias },
      longValid: dailyBias !== "bearish" && h4Bias !== "bearish",
      shortValid: dailyBias !== "bullish" && h4Bias !== "bullish",
    };
  }

  // HTF Top-Down Alignment Gate: if daily is not in the direction of the trade, penalise heavily
  if (htf) {
    const biasDir = bias === "Long" ? "bullish" : bias === "Short" ? "bearish" : null;
    const dailyBias = htf.biasMap?.daily;
    if (biasDir && dailyBias && dailyBias !== "ranging" && dailyBias !== biasDir) {
      // Daily opposes signal direction: penalise by 20 points — a hard institutional rule
      orderFlowBonus.total -= 20;
      orderFlowBonus.detail.push("HTF conflict: Daily trend opposes signal direction (-20)");
      // Downgrade actionability if the gate fails
      if (actionability === "go") actionability = "wait";
    } else if (htf.aligned) {
      orderFlowBonus.total += 10;
      orderFlowBonus.detail.push("HTF top-down all timeframes aligned (+10)");
      orderFlowSignals.push("htf_aligned");
    }
    if (htf.longValid && bias === "Long") {
      orderFlowBonus.total += 5;
      orderFlowBonus.detail.push("Daily+4H long gate valid (+5)");
    }
    if (htf.shortValid && bias === "Short") {
      orderFlowBonus.total += 5;
      orderFlowBonus.detail.push("Daily+4H short gate valid (+5)");
    }
  }

  // Order Blocks
  for (const [key, t] of Object.entries(analysis.timeframes)) {
    const ob = t.orderBlocks;
    if (!ob) continue;
    const tfLabel = t.label || key;
    const weight = key === "daily" ? 15 : key === "h4" ? 12 : key === "h1" ? 8 : 5;
    if (ob.priceInBullishOB && bias === "Long") {
      orderFlowBonus.total += weight;
      orderFlowBonus.detail.push(`${tfLabel}: Price in bullish order block (+${weight})`);
      orderFlowSignals.push(`${key}_bull_OB`);
    }
    if (ob.priceInBearishOB && bias === "Short") {
      orderFlowBonus.total += weight;
      orderFlowBonus.detail.push(`${tfLabel}: Price in bearish order block (+${weight})`);
      orderFlowSignals.push(`${key}_bear_OB`);
    }
  }

  // Fair Value Gaps
  for (const [key, t] of Object.entries(analysis.timeframes)) {
    const fvg = t.fairValueGaps;
    if (!fvg) continue;
    const tfLabel = t.label || key;
    const weight = key === "daily" ? 12 : key === "h4" ? 10 : key === "h1" ? 7 : 4;
    if (fvg.bullish?.some(g => g.pullbackSignal) && bias === "Long") {
      orderFlowBonus.total += weight;
      orderFlowBonus.detail.push(`${tfLabel}: Bullish FVG pullback signal (+${weight})`);
      orderFlowSignals.push(`${key}_FVG_bull`);
    }
    if (fvg.bearish?.some(g => g.pullbackSignal) && bias === "Short") {
      orderFlowBonus.total += weight;
      orderFlowBonus.detail.push(`${tfLabel}: Bearish FVG pullback signal (+${weight})`);
      orderFlowSignals.push(`${key}_FVG_bear`);
    }
    // Unfilled FVGs below price = bullish magnet; above = bearish magnet
    if ((fvg.unfilledBelow || 0) >= 2 && bias === "Long") {
      orderFlowBonus.total += 4;
      orderFlowBonus.detail.push(`${tfLabel}: ${fvg.unfilledBelow} unfilled bullish FVGs below price (support magnets) (+4)`);
    }
    if ((fvg.unfilledAbove || 0) >= 2 && bias === "Short") {
      orderFlowBonus.total += 4;
      orderFlowBonus.detail.push(`${tfLabel}: ${fvg.unfilledAbove} unfilled bearish FVGs above price (resistance magnets) (+4)`);
    }
  }

  // Liquidity Sweeps (the highest-conviction order-flow signal)
  for (const [key, t] of Object.entries(analysis.timeframes)) {
    const sw = t.liquiditySweeps;
    if (!sw) continue;
    const tfLabel = t.label || key;
    const weight = key === "h1" ? 20 : key === "m15" ? 18 : key === "h4" ? 15 : key === "m5" ? 12 : 8;
    if (sw.activeBullishSweep && bias === "Long") {
      orderFlowBonus.total += weight;
      orderFlowBonus.detail.push(`${tfLabel}: Confirmed bullish liquidity sweep (stop-hunt + reversal) (+${weight})`);
      orderFlowSignals.push(`${key}_liq_sweep_bull`);
      // Sweep confirmation upgrades actionability
      if (actionability === "wait" || actionability === "no-trigger") actionability = "go";
    }
    if (sw.activeBearishSweep && bias === "Short") {
      orderFlowBonus.total += weight;
      orderFlowBonus.detail.push(`${tfLabel}: Confirmed bearish liquidity sweep (stop-hunt + reversal) (+${weight})`);
      orderFlowSignals.push(`${key}_liq_sweep_bear`);
      if (actionability === "wait" || actionability === "no-trigger") actionability = "go";
    }
    if (sw.pendingBullishSweep && bias === "Long") {
      orderFlowBonus.total += Math.round(weight * 0.4);
      orderFlowBonus.detail.push(`${tfLabel}: Pending bullish sweep (not yet confirmed) (+${Math.round(weight * 0.4)})`);
      if (actionability === "no-trigger") actionability = "wait";
    }
    if (sw.pendingBearishSweep && bias === "Short") {
      orderFlowBonus.total += Math.round(weight * 0.4);
      orderFlowBonus.detail.push(`${tfLabel}: Pending bearish sweep (not yet confirmed) (+${Math.round(weight * 0.4)})`);
      if (actionability === "no-trigger") actionability = "wait";
    }
  }

  // ---- ADVANCED ORDER-FLOW SCORING (June 2026 upgrade) ----
  // Scored from the PRIMARY timeframe (h1 or first available)
  const primaryTF = analysis.timeframes?.h1 || analysis.timeframes?.h4 || analysis.timeframes?.daily || null;
  if (primaryTF) {
    const tfW = 1; // primary TF base weight

    // MSS (Market Structure Shift) — highest quality reversal signal
    if (primaryTF.mss?.bullishMSS?.confirmed && bias === "Long") {
      orderFlowBonus.total += 14;
      orderFlowBonus.detail.push("Bullish MSS confirmed (CHoCH — structure flipped bullish) (+14)");
      orderFlowSignals.push("mss_bull");
      if (actionability === "no-trigger") actionability = "wait";
    }
    if (primaryTF.mss?.bearishMSS?.confirmed && bias === "Short") {
      orderFlowBonus.total += 14;
      orderFlowBonus.detail.push("Bearish MSS confirmed (CHoCH — structure flipped bearish) (+14)");
      orderFlowSignals.push("mss_bear");
      if (actionability === "no-trigger") actionability = "wait";
    }

    // Breaker Blocks — premium re-entry zones after structure break
    if (primaryTF.breakerBlocks?.priceInBullishBreaker && bias === "Long") {
      const q = primaryTF.breakerBlocks.bullish.find(b => b.inRetestZone)?.quality;
      const pts = q === "HIGH" ? 12 : 8;
      orderFlowBonus.total += pts;
      orderFlowBonus.detail.push(`Price in Bullish Breaker Block${q === "HIGH" ? " (HIGH quality)" : ""} (+${pts})`);
      orderFlowSignals.push("breaker_bull");
    }
    if (primaryTF.breakerBlocks?.priceInBearishBreaker && bias === "Short") {
      const q = primaryTF.breakerBlocks.bearish.find(b => b.inRetestZone)?.quality;
      const pts = q === "HIGH" ? 12 : 8;
      orderFlowBonus.total += pts;
      orderFlowBonus.detail.push(`Price in Bearish Breaker Block${q === "HIGH" ? " (HIGH quality)" : ""} (+${pts})`);
      orderFlowSignals.push("breaker_bear");
    }

    // Inversion FVG — high-precision flip zones
    if (primaryTF.ifvg?.priceInBullishIFVG && bias === "Long") {
      orderFlowBonus.total += 10;
      orderFlowBonus.detail.push("Price in Bullish IFVG (inverted FVG — old resistance now support) (+10)");
      orderFlowSignals.push("ifvg_bull");
    }
    if (primaryTF.ifvg?.priceInBearishIFVG && bias === "Short") {
      orderFlowBonus.total += 10;
      orderFlowBonus.detail.push("Price in Bearish IFVG (inverted FVG — old support now resistance) (+10)");
      orderFlowSignals.push("ifvg_bear");
    }

    // OTE Golden Pocket — optimal Fibonacci entry zone
    if (primaryTF.ote?.atGoldenPocket) {
      const oteDir = primaryTF.ote.direction;
      if ((oteDir === "Long" && bias === "Long") || (oteDir === "Short" && bias === "Short")) {
        orderFlowBonus.total += 11;
        orderFlowBonus.detail.push(`OTE Golden Pocket (70.5% Fib retracement — optimal institutional entry) (+11)`);
        orderFlowSignals.push("ote_golden");
      }
    } else if (primaryTF.ote?.inOTE) {
      const oteDir = primaryTF.ote.direction;
      if ((oteDir === "Long" && bias === "Long") || (oteDir === "Short" && bias === "Short")) {
        orderFlowBonus.total += 6;
        orderFlowBonus.detail.push("Price in OTE zone (62-79% Fib retracement) (+6)");
        orderFlowSignals.push("ote_zone");
      }
    }

    // Killzone bonus — trading in a high-probability time window
    if (primaryTF.killzone?.inSilverBullet) {
      orderFlowBonus.total += 9;
      orderFlowBonus.detail.push("Silver Bullet window active (09:30-11:00 NY — highest-probability window) (+9)");
      orderFlowSignals.push("silver_bullet");
    } else if (primaryTF.killzone?.inKillzone && !primaryTF.killzone?.shouldAvoid) {
      orderFlowBonus.total += 5;
      orderFlowBonus.detail.push(`Active killzone: ${(primaryTF.killzone.activeZones[0]?.name) || "London/NY"} (+5)`);
      orderFlowSignals.push("killzone");
    } else if (primaryTF.killzone?.shouldAvoid) {
      orderFlowBonus.total -= 8;
      orderFlowBonus.detail.push("NY Lunch chop zone active — reduced confidence (-8)");
    }

    // Power of Three: Distribution phase = highest quality execution timing
    if (primaryTF.powerOfThree?.phase === "Distribution") {
      orderFlowBonus.total += 6;
      orderFlowBonus.detail.push("AMD Distribution phase — true directional move underway (+6)");
      orderFlowSignals.push("amd_distribution");
    } else if (primaryTF.powerOfThree?.phase?.includes("Manipulation")) {
      // Manipulation (Judas swing) - confirm direction before entry
      if (actionability === "go") actionability = "wait";
      orderFlowBonus.detail.push("AMD Manipulation phase (Judas swing) — confirm reversal before entry");
    }

    // Opening Gap magnet
    if (primaryTF.openingGaps?.hasUnfilledGap) {
      const gap = primaryTF.openingGaps.ndog || primaryTF.openingGaps.nwog;
      if (gap) {
        orderFlowBonus.total += 4;
        orderFlowBonus.detail.push(`Unfilled ${gap.type} (${gap.direction}) at ${gap.priceToFill || gap.prevClose} — magnetic level (+4)`);
        orderFlowSignals.push("opening_gap");
      }
    }

    // Draw on Liquidity — nearest target alignment
    const dol = primaryTF.drawOnLiquidity;
    if (dol?.primaryDOL) {
      const dolDir = dol.primaryDOL.direction;
      if ((dolDir === "above" && bias === "Long") || (dolDir === "below" && bias === "Short")) {
        orderFlowBonus.total += 5;
        orderFlowBonus.detail.push(`DOL aligned with bias: ${dol.primaryDOL.type} at ${dol.primaryDOL.level?.toFixed ? dol.primaryDOL.level.toFixed(5) : dol.primaryDOL.level} (+5)`);
        orderFlowSignals.push("dol_aligned");
      }
    }

    // ---- CBDR (Central Bank Dealers Range) ----
    // V4.3 upgrade: CBDR bias alignment adds institutional conviction score
    const cbdrData = primaryTF.cbdr;
    if (cbdrData && (cbdrData.alignedLong || cbdrData.alignedShort)) {
      if ((cbdrData.alignedLong && bias === "Long") || (cbdrData.alignedShort && bias === "Short")) {
        orderFlowBonus.total += 8;
        orderFlowBonus.detail.push(`CBDR confirmed: ${cbdrData.bias} (dealer range ${cbdrData.cbdrLow}–${cbdrData.cbdrHigh}) — institutional bias aligns (+8)`);
        orderFlowSignals.push("cbdr_aligned");
      }
    } else if (cbdrData && cbdrData.bias === "inside") {
      // Inside CBDR = no institutional bias yet — slight caution
      orderFlowBonus.detail.push(`CBDR: price inside dealer range (${cbdrData.cbdrLow}–${cbdrData.cbdrHigh}) — no breakout bias yet`);
    }

    // ---- Silver Bullet Precision Model ----
    // V4.3 upgrade: full Silver Bullet model confidence folded into score
    const sb = primaryTF.silverBullet;
    if (sb) {
      if (sb.ready && sb.direction === bias) {
        // Full Silver Bullet setup confirmed and aligned with our scan direction
        const sbBonus = Math.round(sb.confidence * 0.12); // max +12 at 100% confidence
        orderFlowBonus.total += sbBonus;
        orderFlowBonus.detail.push(`Silver Bullet precision model: ${sb.note} (+${sbBonus})`);
        orderFlowSignals.push("silver_bullet_precision");
      } else if (sb.inWindow && !sb.ready) {
        orderFlowBonus.detail.push(`Silver Bullet window active — sweep or FVG not yet confirmed (monitor)`);
      }
    }

    // ---- Power of Three Framework ----
    // V4.3 upgrade: full AMD framework with Judas swing + Distribution entry
    const po3fw = primaryTF.powerOfThreeFramework;
    if (po3fw && po3fw.actionable && po3fw.tradeDirection === bias) {
      orderFlowBonus.total += 7;
      orderFlowBonus.detail.push(`AMD Framework: ${po3fw.phase} — ${po3fw.manipulation?.detected ? "Judas swing confirmed, " : ""}distribution entry ${po3fw.distribution?.optimalEntry || "FVG/OB"} (+7)`);
      orderFlowSignals.push("amd_framework_distribution");
    } else if (po3fw?.manipulation?.detected && po3fw.tradeDirection !== bias) {
      // AMD direction conflicts with scan — flag it
      orderFlowBonus.total -= 4;
      orderFlowBonus.detail.push(`⚠️ AMD conflict: Judas swing says ${po3fw.tradeDirection} but scan says ${bias} (-4)`);
    }
  }

  // ---- DOM SIGNAL (order book / candle-volume proxy) ----
  // Crypto: real Binance top-20 book. Everything else: volume-profile synthetic.
  // Confirms or conflicts with directional bias — adds/subtracts from score.
  const dom = analysis.domSignal;
  if (dom && dom.signal !== "neutral" && dom.confidence !== "low") {
    const domAgrees = (bias === "Long" && dom.signal === "bullish") ||
                      (bias === "Short" && dom.signal === "bearish");
    const confWeight = dom.confidence === "high" ? 5 : 3;
    if (domAgrees) {
      orderFlowBonus.total += confWeight;
      orderFlowBonus.detail.push(`${dom.src}: ${dom.detail} → confirms ${bias} (+${confWeight})`);
      orderFlowSignals.push("dom_confirm");
    } else {
      orderFlowBonus.total -= confWeight;
      orderFlowBonus.detail.push(`⚠️ ${dom.src}: ${dom.detail} → conflicts with ${bias} (-${confWeight})`);
      orderFlowSignals.push("dom_conflict");
    }
  }

  // ---- OPTIONS FLOW (put/call ratio — institutional positioning) ----
  // Available for equities, ETFs, and major indices via Yahoo Finance options chain.
  // Null for Gold, Forex, Crypto — skipped silently.
  // Heavy puts (PCR > 1.1) = institutions hedging = bearish lean.
  // Light puts (PCR < 0.75) = call buying = bullish lean.
  const opts = analysis.optionsFlow;
  if (opts && opts.signal !== "neutral" && opts.confidence !== "low") {
    const optsAgrees = (bias === "Long" && opts.signal === "bullish") ||
                       (bias === "Short" && opts.signal === "bearish");
    const optsWeight = opts.confidence === "high" ? 6 : 3;
    if (optsAgrees) {
      orderFlowBonus.total += optsWeight;
      orderFlowBonus.detail.push(`Options flow (${opts.src}): PCR ${opts.putCallRatio} — ${opts.detail} → confirms ${bias} (+${optsWeight})`);
      orderFlowSignals.push("options_confirm");
    } else {
      orderFlowBonus.total -= optsWeight;
      orderFlowBonus.detail.push(`⚠️ Options flow (${opts.src}): PCR ${opts.putCallRatio} — ${opts.detail} → conflicts with ${bias} (-${optsWeight})`);
      orderFlowSignals.push("options_conflict");
    }
  }

  // Apply order-flow bonus (clamp so it can't push score above 100)
  score = clamp(score + orderFlowBonus.total, 0, 100);

  return {
    symbol: analysis.symbol,
    price: analysis.price,
    score,
    bias,
    naturalBias,
    directionConflict,
    actionability,
    actionDetails,
    weightedDirection: +weightedDirection.toFixed(3),
    timeframes: breakdown,
    topReasons: topReasons.slice(0, 6),
    // Order-flow institutional layer
    orderFlow: {
      signals: orderFlowSignals,
      bonus: orderFlowBonus.total,
      detail: orderFlowBonus.detail,
      htfTopDown: htf || null,
      // Advanced order-flow from primary TF
      killzone: analysis.timeframes?.h1?.killzone || analysis.timeframes?.h4?.killzone || null,
      mss: analysis.timeframes?.h1?.mss || analysis.timeframes?.h4?.mss || null,
      powerOfThree: analysis.timeframes?.h1?.powerOfThree || analysis.timeframes?.daily?.powerOfThree || null,
      drawOnLiquidity: analysis.timeframes?.h1?.drawOnLiquidity || null,
      ote: analysis.timeframes?.h1?.ote || analysis.timeframes?.m15?.ote || null,
      breakerBlocks: analysis.timeframes?.h1?.breakerBlocks || null,
      ifvg: analysis.timeframes?.h1?.ifvg || null,
      openingGaps: analysis.timeframes?.daily?.openingGaps || analysis.timeframes?.h4?.openingGaps || null,
      // V4.3 additions
      cbdr: analysis.timeframes?.h1?.cbdr || analysis.timeframes?.h4?.cbdr || null,
      silverBullet: analysis.timeframes?.h1?.silverBullet || null,
      powerOfThreeFramework: analysis.timeframes?.h1?.powerOfThreeFramework || analysis.timeframes?.daily?.powerOfThreeFramework || null,
    },
    // V4.4 additions: DOM + options flow
    domSignal: analysis.domSignal || null,
    optionsFlow: analysis.optionsFlow || null,
    generatedAt: new Date().toISOString(),
    note: "Weighted alignment of real indicators + institutional order-flow signals (order blocks, FVGs, liquidity sweeps, HTF top-down). " +
      "'go' requires a confirmed trigger (retest-hold, ORB break, or liquidity sweep reversal). Not financial advice."
  };
}

// ---- Compact one-line summary (for cards/logs) ----
export function fmtConfluenceLine(c) {
  if (!c) return "Confluence: insufficient data";
  const badge = c.actionability === "go" ? "🟢 GO"
    : c.actionability === "wait" ? "🟡 WAIT"
    : c.actionability === "avoid" ? "🔴 AVOID"
    : "⚪ NO TRIGGER";
  return `Confluence ${c.score}/100 · ${c.bias} · ${badge}`;
}

// ---- HTML card for email digests ----
export function fmtConfluenceCard(c) {
  if (!c) return "";
  const badgeColor = c.actionability === "go" ? "#34d399"
    : c.actionability === "wait" ? "#fbbf24"
    : c.actionability === "avoid" ? "#f87171"
    : "#7c8fa3";
  const badgeText = c.actionability === "go" ? "GO"
    : c.actionability === "wait" ? "WAIT"
    : c.actionability === "avoid" ? "AVOID"
    : "NO TRIGGER";
  const barColor = c.bias === "Long" ? "#34d399" : c.bias === "Short" ? "#f87171" : "#7c8fa3";
  const reasons = (c.topReasons || []).slice(0, 4).map(r => `<li style="margin:2px 0">${r}</li>`).join("");
  const notes = (c.actionDetails || []).map(d => `<div style="margin:2px 0">${d.label}: ${d.note}</div>`).join("");
  // Order-flow institutional layer (order blocks, FVGs, liquidity sweeps, HTF top-down)
  // already gets folded into c.score numerically — but until now the WHY was
  // never shown, just the net effect on the number. Surface it explicitly.
  const orderFlowDetail = c.orderFlow?.detail || [];
  const orderFlowBonus = c.orderFlow?.bonus ?? 0;

  // Build advanced order-flow context bar
  const kz = c.orderFlow?.killzone;
  const mss = c.orderFlow?.mss;
  const po3 = c.orderFlow?.powerOfThree;
  const ote = c.orderFlow?.ote;
  const kzLabel = kz?.inSilverBullet ? "🎯 Silver Bullet" : kz?.inKillzone && !kz?.shouldAvoid ? `⚡ ${kz.activeZones[0]?.name || "Killzone"}` : kz?.shouldAvoid ? "⚠️ NY Lunch" : "⚪ No KZ";
  const mssLabel = mss?.choch === "bullish" ? "🔼 Bullish CHoCH" : mss?.choch === "bearish" ? "🔽 Bearish CHoCH" : null;
  const po3Label = po3?.phase ? `AMD: ${po3.phase.split(" ")[0]}` : null;
  const oteLabel = ote?.atGoldenPocket ? "🎯 OTE Golden" : ote?.inOTE ? "📐 OTE Zone" : null;

  const advancedBar = [kzLabel, mssLabel, po3Label, oteLabel].filter(Boolean).join(" · ");

  const orderFlowBlock = `
    <div style="margin-top:8px;padding-top:8px;border-top:1px solid #1f1f30">
      ${advancedBar ? `<div style="font-size:11px;color:#94a3b8;margin-bottom:4px">${advancedBar}</div>` : ""}
      <div style="font-size:11px;font-weight:700;color:${orderFlowBonus >= 0 ? '#a78bfa' : '#f87171'}">
        📐 Order-Flow Signals (${orderFlowBonus >= 0 ? "+" : ""}${orderFlowBonus} to score)
      </div>
      ${orderFlowDetail.length ? `<ul style="margin:4px 0 0 16px;padding:0;font-size:11px;color:#c4b5fd">
        ${orderFlowDetail.map(d => `<li style="margin:2px 0">${d}</li>`).join("")}
      </ul>` : "<div style='font-size:11px;color:#6b7280;margin-top:2px'>No order-flow signals active</div>"}
    </div>`;
  return `
  <div style="border:1px solid #2a2a42;border-radius:8px;padding:12px;margin:8px 0;background:#0f0f1a">
    <div style="display:flex;justify-content:space-between;align-items:center">
      <span style="font-size:14px;font-weight:700;color:#fff">Confluence: <span style="color:${barColor}">${c.score}/100 · ${c.bias}</span></span>
      <span style="background:${badgeColor};color:#09090f;padding:2px 10px;border-radius:20px;font-weight:700;font-size:12px">${badgeText}</span>
    </div>
    <div style="background:#1a1a28;border-radius:4px;height:6px;margin:8px 0;overflow:hidden">
      <div style="background:${barColor};height:6px;width:${c.score}%"></div>
    </div>
    ${reasons ? `<ul style="margin:4px 0 0 16px;padding:0;font-size:11px;color:#b0bdcc">${reasons}</ul>` : ""}
    ${notes ? `<div style="margin-top:6px;font-size:11px;color:#fbbf24">${notes}</div>` : ""}
    ${orderFlowBlock}
  </div>`;
}
