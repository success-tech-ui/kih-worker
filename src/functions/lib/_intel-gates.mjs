// Intel Gates for Execution Agents
// Called by: execute.mjs, confirm-trade.mjs, deep-analysis.mjs
// Returns: { canExecute, reason, intel, warnings, shouldManualConfirm }

import { aggregateIntel } from "./_intel-aggregate.mjs";

/**
 * Check if execution should proceed based on intel gates
 * Hard blocks: calendar high-impact events, extreme news risk
 * Soft gates: COT headwinds (still allowed, just noted)
 * 
 * @param {object} setup - Setup being executed {symbol, direction, grade, ...}
 * @param {string} accountType - "demo" or "live"
 * @returns {object} {canExecute, reason, intel, warnings, shouldManualConfirm}
 */
export async function checkIntelGates(setup, accountType = "demo") {
  let intel = null;
  let canExecute = true;
  let shouldManualConfirm = false;
  const warnings = [];
  let reason = "All intel gates clear";

  try {
    intel = await aggregateIntel();
  } catch (e) {
    // Intel fetch failed, but don't block execution
    console.warn("Intel fetch failed in checkIntelGates:", e.message);
    return {
      canExecute: true,
      reason: "Intel unavailable, proceeding with caution",
      intel: null,
      warnings: ["⚠️ Market intel unavailable — proceed manually or wait"],
      shouldManualConfirm: true
    };
  }

  // ========== HARD BLOCKS ==========
  if (intel?.executionGate?.allow === false) {
    canExecute = false;
    reason = intel.executionGate.blockReason || "Intel execution gate blocked";
    warnings.push(`🔴 EXECUTION BLOCKED: ${reason}`);
    
    // Add specific warnings from intel
    if (intel.warnings && intel.warnings.length > 0) {
      warnings.push(...intel.warnings);
    }

    return { canExecute, reason, intel, warnings, shouldManualConfirm: false };
  }

  // ========== SOFT GATES (Cautions) ==========
  if (intel?.marketStatus) {
    // Calendar approaching (not imminent, but within 1 hour)
    if (intel.marketStatus.calendar?.minutesToImpact) {
      const minToImpact = intel.marketStatus.calendar.minutesToImpact;
      if (minToImpact > 15 && minToImpact < 60) {
        warnings.push(
          `⚠️ High-impact event in ${minToImpact} min: ${intel.marketStatus.calendar.nextHighImpact}`
        );
        shouldManualConfirm = true;
      }
    }

    // News high-risk (allow, but flag)
    if (intel.marketStatus.news?.riskLevel === "high") {
      warnings.push(`⚠️ High news risk: ${intel.marketStatus.news.sentiment.toUpperCase()} sentiment`);
      shouldManualConfirm = true;
    }

    // COT headwind (allow, but note)
    const headwind = detectCOTHeadwind(setup, intel.marketStatus.positioning);
    if (headwind) {
      warnings.push(`💼 ${headwind}`);
      // Light caution but not block
    }

    // Retail extreme (for non-fade setups)
    if (intel.retail?.shouldFade && !isFadeSetup(setup, intel.retail)) {
      warnings.push(`🔄 Retail overbought opposite direction — consider smaller size`);
    }
  }

  // ========== LIVE ACCOUNT RESTRICTIONS ==========
  if (accountType === "live" && shouldManualConfirm) {
    // For live accounts, soft gates become hard blocks until manually confirmed
    if (warnings.length > 0) {
      return {
        canExecute: false,
        reason: "Live account: market conditions require manual confirmation",
        intel,
        warnings,
        shouldManualConfirm: true
      };
    }
  }

  return {
    canExecute,
    reason: warnings.length > 0 ? "Cautions detected — review before placing" : reason,
    intel,
    warnings,
    shouldManualConfirm: shouldManualConfirm && warnings.length > 0
  };
}

/**
 * Detect if COT positioning is a headwind for this setup
 */
function detectCOTHeadwind(setup, positioning) {
  if (!positioning) return null;

  if (setup.symbol === "XAUUSD" || setup.symbol === "XAU/USD") {
    const goldSent = positioning.gold;
    if (setup.direction?.toLowerCase() === "long" && goldSent === "net-short") {
      return "Gold: Institutions net-short vs your LONG (headwind)";
    } else if (setup.direction?.toLowerCase() === "short" && goldSent === "net-long") {
      return "Gold: Institutions net-long vs your SHORT (headwind)";
    }
  } else if (setup.symbol?.includes("EUR") || setup.symbol?.includes("GBP")) {
    const currSent = positioning.currencies;
    if (setup.direction?.toLowerCase() === "long" && currSent === "net-short") {
      return "Currencies: Institutions net-short vs your LONG (headwind)";
    } else if (setup.direction?.toLowerCase() === "short" && currSent === "net-long") {
      return "Currencies: Institutions net-long vs your SHORT (headwind)";
    }
  }

  return null;
}

/**
 * Check if this setup is actually a fade (trying to sell overbought retail long)
 */
function isFadeSetup(setup, retail) {
  if (!retail?.shouldFade) return false;
  
  // Check if setup direction is opposite to retail's extreme direction
  const extremeSymbol = retail.mostExtreme?.symbol;
  if (extremeSymbol && setup.symbol.includes(extremeSymbol.split("/")[0])) {
    const retailLong = retail.mostExtreme?.retailLongPct > 50;
    const setupShort = setup.direction?.toLowerCase() === "short";
    return retailLong && setupShort; // We're shorting overbought long = fade
  }

  return false;
}

/**
 * Format intel gates for email/user display
 */
export function formatIntelGatesForEmail(gatesResult) {
  if (!gatesResult) return "";

  const { canExecute, reason, intel, warnings, shouldManualConfirm } = gatesResult;

  let html = `
    <div style="background:${canExecute ? "rgba(16,185,129,.08)" : "rgba(244,63,94,.08)"};border:1px solid ${canExecute ? "rgba(16,185,129,.3)" : "rgba(244,63,94,.3)"};border-radius:8px;padding:12px;margin:12px 0;font-size:0.85rem">
      <div style="color:${canExecute ? "#34d399" : "#fb7185"};font-weight:700;margin-bottom:6px">
        ${canExecute ? "✅ Intel Gates CLEAR" : "🔴 Intel Gates BLOCKED"}
      </div>
      <div style="color:var(--tx3);margin-bottom:6px">${reason}</div>
  `;

  if (warnings && warnings.length > 0) {
    html += `<div style="margin-top:6px;padding-top:6px;border-top:1px solid rgba(255,255,255,.1)">`;
    warnings.forEach(w => {
      html += `<div style="margin:4px 0;color:var(--amber-l)">• ${w}</div>`;
    });
    html += `</div>`;
  }

  if (shouldManualConfirm) {
    html += `<div style="margin-top:6px;color:#fbbf24;font-weight:700">⚠️ Manual confirmation required before execution</div>`;
  }

  html += `</div>`;

  return html;
}

/**
 * Format intel gates for console/agent logging
 */
export function formatIntelGatesForLog(gatesResult) {
  if (!gatesResult) return "";

  const { canExecute, reason, warnings } = gatesResult;

  let log = `[INTEL GATES] ${canExecute ? "✅ CLEAR" : "🔴 BLOCKED"} — ${reason}`;
  if (warnings && warnings.length > 0) {
    log += `\n${warnings.map(w => `  ${w}`).join("\n")}`;
  }

  return log;
}

export { aggregateIntel };
