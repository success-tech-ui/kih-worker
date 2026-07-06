// Intel-Weighted Grading Module
// Takes raw scan grade + intel data, returns adjusted grade + reasoning
// Used by all scan functions to factor market conditions into trade assessment

const GRADE_RANK = { "A+": 0, "A": 1, "B+": 2, "B": 3, "C": 4 };
const RANK_GRADE = { 0: "A+", 1: "A", 2: "B+", 3: "B", 4: "C" };

/**
 * Adjust grade based on market intelligence
 * @param {string} baseGrade - Original grade (A+, A, B+, B, C)
 * @param {object} intel - Intel data from aggregateIntel()
 * @param {object} setup - Setup details { score, direction, symbol }
 * @returns {object} { adjustedGrade, adjustment, reasoning, signals }
 */
export function applyIntelWeighting(baseGrade, intel, setup = {}) {
  const signals = {
    calendarImpact: null,
    newsImpact: null,
    cotAlignment: null,
    retailFadeBoost: null
  };

  let rankAdj = 0;
  const reasons = [];

  // ========== CALENDAR GATE ==========
  // High-impact event within 15 minutes: reduce grade 1 level
  if (intel?.marketStatus?.calendar?.safe === false) {
    const impact = intel.marketStatus.calendar.nextHighImpact;
    const minToImpact = intel.marketStatus.calendar.minutesToImpact || 0;

    if (minToImpact < 15) {
      rankAdj += 1; // Reduce grade (higher rank = weaker)
      reasons.push(`🔴 ${impact} in ${minToImpact} min — reduce grade`);
      signals.calendarImpact = 'blocked_high_impact';
    } else if (minToImpact < 30) {
      rankAdj += 0.5; // Light reduction
      reasons.push(`🟡 ${impact} in ${minToImpact} min — caution`);
      signals.calendarImpact = 'approaching_impact';
    }
  } else if (intel?.marketStatus?.calendar?.safe === true) {
    reasons.push(`✅ Calendar clear`);
    signals.calendarImpact = 'clear';
  }

  // ========== NEWS SENTIMENT GATE ==========
  // High news risk: reduce 0.5 level; bearish sentiment for LONG setups, reduce 0.5
  if (intel?.marketStatus?.news) {
    const riskLevel = intel.marketStatus.news.riskLevel;
    const sentiment = intel.marketStatus.news.sentiment;

    if (riskLevel === 'high') {
      rankAdj += 0.5;
      reasons.push(`⚠️ High news risk — caution`);
      signals.newsImpact = 'high_risk';
    } else if (sentiment === 'bearish' && setup.direction === 'long') {
      rankAdj += 0.25;
      reasons.push(`📉 Bearish headlines for LONG setup`);
      signals.newsImpact = 'sentiment_mismatch';
    } else if (sentiment === 'bullish' && setup.direction === 'short') {
      rankAdj += 0.25;
      reasons.push(`📈 Bullish headlines for SHORT setup`);
      signals.newsImpact = 'sentiment_mismatch';
    } else if (riskLevel === 'low' && sentiment !== 'bearish') {
      reasons.push(`✅ News sentiment aligned`);
      signals.newsImpact = 'favorable';
    }
  }

  // ========== COT POSITIONING ALIGNMENT ==========
  // If institutional positioning aligns with our direction, boost 0.5 level
  if (intel?.marketStatus?.positioning) {
    const goldSent = intel.marketStatus.positioning.gold || 'unknown';
    const currSent = intel.marketStatus.positioning.currencies || 'unknown';

    let aligned = false;

    if (setup.symbol === 'XAUUSD' || setup.symbol === 'XAU/USD') {
      if (setup.direction === 'long' && goldSent === 'net-long') {
        rankAdj -= 0.5; // Boost grade (lower rank = stronger)
        reasons.push(`💼 Gold: Institutions net-long → boost LONG setup`);
        aligned = true;
        signals.cotAlignment = 'boost_long';
      } else if (setup.direction === 'short' && goldSent === 'net-short') {
        rankAdj -= 0.5;
        reasons.push(`💼 Gold: Institutions net-short → boost SHORT setup`);
        aligned = true;
        signals.cotAlignment = 'boost_short';
      } else if (setup.direction === 'long' && goldSent === 'net-short') {
        rankAdj += 0.25; // Light caution
        reasons.push(`💼 Gold: Institutions net-short vs LONG setup`);
        signals.cotAlignment = 'headwind_long';
      }
    } else if (setup.symbol?.includes('EUR') || setup.symbol?.includes('GBP')) {
      if (setup.direction === 'short' && currSent === 'net-short') {
        rankAdj -= 0.5;
        reasons.push(`💼 Currencies: Institutions net-short → boost SHORT`);
        aligned = true;
        signals.cotAlignment = 'boost_short';
      } else if (setup.direction === 'long' && currSent === 'net-long') {
        rankAdj -= 0.5;
        reasons.push(`💼 Currencies: Institutions net-long → boost LONG`);
        aligned = true;
        signals.cotAlignment = 'boost_long';
      }
    }

    if (!aligned && goldSent !== 'unknown') {
      reasons.push(`💼 COT positioning neutral`);
    }
  }

  // ========== RETAIL FADE SIGNAL ==========
  // If retail is extremely overbought and we're fading (shorting overbought long setup)
  // boost the grade 0.5 level
  if (intel?.retail?.shouldFade && setup.direction === 'short') {
    const extremity = intel.retail.mostExtreme?.extremity || 0;
    if (extremity > 15) {
      rankAdj -= 0.5;
      reasons.push(`🔄 Retail extreme (${extremity.toFixed(0)}% off-center) → boost SHORT fade`);
      signals.retailFadeBoost = 'fade_boost_short';
    }
  } else if (intel?.retail?.shouldFade && setup.direction === 'long') {
    // If retail is extreme short and we're going long, light boost
    const extremity = intel.retail.mostExtreme?.extremity || 0;
    if (extremity > 15) {
      rankAdj -= 0.25;
      reasons.push(`🔄 Retail extreme short → light boost LONG`);
      signals.retailFadeBoost = 'fade_boost_long';
    }
  }

  // ========== APPLY ADJUSTMENT ==========
  const basRank = GRADE_RANK[baseGrade] ?? 4;
  const adjRank = Math.max(0, Math.min(4, basRank + rankAdj));
  const adjustedGrade = RANK_GRADE[Math.round(adjRank)] || baseGrade;

  // Special case: if adjusted grade would be C due to intel, flag for manual review
  let requiresConfirm = adjustedGrade === 'C' && baseGrade !== 'C';

  return {
    baseGrade,
    adjustedGrade,
    adjustment: (basRank - adjRank).toFixed(2),
    requiresConfirm,
    reasons,
    signals,
    intelApplied: reasons.length > 1 // More than just the "clear" message
  };
}

/**
 * Format intel reasoning for email
 */
export function formatIntelReasoning(intelResult) {
  if (!intelResult || !intelResult.reasons || intelResult.reasons.length === 0) {
    return 'No intelligence gates applied.';
  }

  const key = intelResult.reasons.length > 2 ? 'Major Signals' : 'Market Context';
  return `<strong>${key}:</strong><br>${intelResult.reasons.map(r => `• ${r}`).join('<br>')}`;
}

/**
 * Create intel summary table for control panel
 */
export function buildIntelSummaryTable(intel) {
  if (!intel) return null;

  const rows = [];

  if (intel.marketStatus?.calendar) {
    const cal = intel.marketStatus.calendar;
    rows.push({
      label: 'Economic Calendar',
      status: cal.safe ? '✅ Clear' : '🔴 Event Alert',
      detail: cal.nextHighImpact || 'None soon',
      impact: 'Blocks auto-execution'
    });
  }

  if (intel.marketStatus?.news) {
    const news = intel.marketStatus.news;
    rows.push({
      label: 'News Sentiment',
      status: news.riskLevel === 'high' ? '⚠️ High Risk' : `📰 ${news.sentiment}`,
      detail: `${news.headlineCount} headlines`,
      impact: news.riskLevel === 'high' ? 'Reduce grade' : 'Context only'
    });
  }

  if (intel.marketStatus?.positioning) {
    const pos = intel.marketStatus.positioning;
    rows.push({
      label: 'Institutional Bias',
      status: pos.gold === 'net-long' ? '🟢 Long' : pos.gold === 'net-short' ? '🔴 Short' : '⚪ Balanced',
      detail: `Gold: ${pos.gold || '—'}`,
      impact: 'Can boost aligned setups'
    });
  }

  if (intel.retail?.mostExtreme) {
    const retail = intel.retail.mostExtreme;
    rows.push({
      label: 'Retail Positioning',
      status: intel.retail.shouldFade ? '🔄 Extreme' : '⚪ Normal',
      detail: `${retail.symbol}: ${retail.extremity?.toFixed(0)}% off-center`,
      impact: intel.retail.shouldFade ? 'Boost fade setups' : 'Neutral'
    });
  }

  return rows;
}

export { GRADE_RANK, RANK_GRADE };
