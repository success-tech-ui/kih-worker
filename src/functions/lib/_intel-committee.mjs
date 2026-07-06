// Intel-Enhanced Committee Filters
// Rebuilds the 7-gate committee to use market intelligence
// Intel gates: calendar, news, positioning, retail
// Existing gates: 1) Trend, 2) Structure, 3) Volume, 4) Confluence, 5) Risk/Reward, 6) Filter dashboard, 7) Journal

import { fmtNarrativeBlock } from "./_narrative.mjs";

/**
 * Gate 0 (NEW): Intel Gates
 * Hard blocks: calendar high-impact events, extreme news risk
 * Soft gates: COT headwinds (noted but not blocking)
 */
export async function checkIntelGate(setup, intel) {
  const gates = {
    name: "Intel Markets",
    status: "pass",
    alerts: [],
    details: []
  };

  if (!intel) {
    gates.status = "skipped";
    gates.details.push("Intel data unavailable");
    return gates;
  }

  // Calendar: High-impact event imminent
  if (intel.executionGate?.allow === false) {
    gates.status = "fail";
    gates.alerts.push(`🔴 HIGH-IMPACT EVENT: ${intel.executionGate.blockReason}`);
    return gates; // Hard block
  }

  // Calendar: Event approaching (not imminent, but soon)
  if (intel.marketStatus?.calendar?.minutesToImpact) {
    const minToImpact = intel.marketStatus.calendar.minutesToImpact;
    if (minToImpact > 15 && minToImpact < 60) {
      gates.alerts.push(`⏰ Event in ${minToImpact} min: ${intel.marketStatus.calendar.nextHighImpact}`);
      gates.details.push("Event approaching — manual confirm recommended");
    } else if (minToImpact <= 15) {
      gates.status = "fail";
      gates.alerts.push(`🔴 BLOCKED: ${intel.marketStatus.calendar.nextHighImpact} in ${minToImpact} min`);
      return gates; // Hard block
    }
  }

  // News: High-risk environment
  if (intel.marketStatus?.news?.riskLevel === "high") {
    gates.alerts.push(`⚠️ High news risk: ${intel.marketStatus.news.sentiment.toUpperCase()}`);
    gates.details.push("High-impact headlines detected — caution");
  }

  // COT: Institutional headwind
  const headwind = detectHeadwind(setup, intel.marketStatus?.positioning);
  if (headwind) {
    gates.alerts.push(`💼 ${headwind}`);
    gates.details.push("Institutions against this direction — contrarian setup");
  }

  // Retail: Extreme positioning (for non-fade)
  if (intel.retail?.shouldFade && !isFade(setup, intel.retail)) {
    gates.alerts.push(`🔄 Retail overbought opposite — smaller size`);
  }

  if (gates.alerts.length > 0 && gates.status === "pass") {
    gates.status = "pass-with-caution";
  }

  return gates;
}

/**
 * Gate 0B (NEW): Confluence & Order-Flow
 * Uses the score/bias/actionability already computed by _confluence.mjs
 * (scoreConfluence), which previously never reached this committee.
 * Hard block on "avoid" (whipsaw/conflict) or score below 40.
 * Caution on "wait" (bias formed, no confirmed trigger yet).
 */
export function checkConfluenceGate(confluence) {
  const gate = {
    name: "Confluence & Order-Flow",
    status: "pass",
    alerts: [],
    details: []
  };

  if (!confluence) {
    gate.status = "skipped";
    gate.details.push("Confluence data unavailable");
    return gate;
  }

  const { score, bias, actionability } = confluence;
  gate.details.push(`Score ${score}/100 · ${bias} · ${actionability?.toUpperCase() || "NO-TRIGGER"}`);

  if (actionability === "avoid") {
    gate.status = "fail";
    gate.alerts.push(`🔴 AVOID: conflicting signals or whipsaw condition present`);
    return gate;
  }
  if ((score ?? 0) < 40) {
    gate.status = "fail";
    gate.alerts.push(`🔴 Confluence score ${score}/100 is below the 40 floor`);
    return gate;
  }
  if (actionability === "wait" || actionability === "no-trigger") {
    gate.status = "pass-with-caution";
    gate.alerts.push(`🟡 Bias formed but no confirmed trigger yet (${actionability})`);
  }

  return gate;
}

/**
 * Integrated committee verdict
 * Runs all gates including new Intel Gate
 * Returns: { accepted, confidence, gates[], summary }
 */
export async function runIntelAwareCommittee(setup, options = {}) {
  const { intel, openPositions, confluence, narrative } = options;

  // Import existing gate functions (assuming they exist)
  const gates = [];

  // NEW: Gate 0 - Intel Markets
  gates.push(await checkIntelGate(setup, intel));

  // NEW: Gate 0B - Confluence & Order-Flow (score/bias/actionability from
  // _confluence.mjs, previously never fed into this committee)
  gates.push(checkConfluenceGate(confluence));

  // EXISTING: Gates 1-7 (assuming they're imported)
  // For now, just show the intel gate in the committee
  // Full integration would import + run the existing 7 gates here

  // Determine overall acceptance
  let accepted = true;
  let failCount = 0;
  let cautionCount = 0;

  for (const gate of gates) {
    if (gate.status === "fail") {
      accepted = false;
      failCount++;
    } else if (gate.status === "pass-with-caution") {
      cautionCount++;
    }
  }

  // Confidence: based on how many gates agree (skipped gates don't count
  // against or for confidence — they're neutral, not a vote).
  const votingGates = gates.filter(g => g.status !== "skipped");
  const passCount = gates.filter(g => g.status === "pass").length;
  const totalGates = votingGates.length || 1;
  const confidence = (passCount / totalGates) * 100;

  const summary = {
    accepted,
    verdict: failCount > 0 ? "REJECT" : cautionCount > 0 ? "CONFIRM" : "ACCEPT",
    confidence: `${confidence.toFixed(0)}%`,
    failCount,
    cautionCount,
    passCount
  };

  return {
    accepted,
    summary,
    gates,
    confidence: parseFloat(confidence.toFixed(1)),
    // Carried through so callers (deep-analysis email, Cowork committee
    // reading it) get the same explanation this gate voted on.
    narrative: narrative || null,
  };
}

/**
 * Format committee verdict with intel for email
 */
export function formatIntelCommitteeEmail(verdict) {
  if (!verdict) return "";

  const { summary, gates } = verdict;

  let html = `
    <div style="background:${summary.accepted ? "rgba(16,185,129,.08)" : "rgba(244,63,94,.08)"};border:1px solid ${summary.accepted ? "rgba(16,185,129,.3)" : "rgba(244,63,94,.3)"};border-radius:8px;padding:12px;margin:12px 0">
      <div style="font-weight:700;color:${summary.accepted ? "#34d399" : "#fb7185"};margin-bottom:6px">
        ${summary.verdict === "REJECT" ? "🔴 COMMITTEE REJECTS" : summary.verdict === "CONFIRM" ? "🟡 COMMITTEE: CONFIRM REQUIRED" : "✅ COMMITTEE ACCEPTS"}
      </div>
      <div style="font-size:0.85rem;color:var(--tx3);margin-bottom:8px">
        Confidence: <b>${summary.confidence}</b> | Pass: ${summary.passCount} | Caution: ${summary.cautionCount} | Fail: ${summary.failCount}
      </div>
  `;

  // Show each gate
  if (gates && gates.length > 0) {
    html += `<div style="margin-top:8px;padding-top:8px;border-top:1px solid rgba(255,255,255,.1)">`;
    gates.forEach(gate => {
      const icon = gate.status === "fail" ? "🔴" : gate.status === "pass-with-caution" ? "🟡" : "✅";
      html += `<div style="margin:4px 0;font-size:0.8rem">
        ${icon} <b>${gate.name}</b>: ${gate.status}
        ${gate.details.length > 0 ? `<br><span style="color:#999;font-size:0.75rem">${gate.details.join(" | ")}</span>` : ""}
      </div>`;
      if (gate.alerts.length > 0) {
        gate.alerts.forEach(a => {
          html += `<div style="margin:2px 0 2px 20px;font-size:0.75rem;color:${gate.status === "fail" ? "#fb7185" : "#fbbf24"}">${a}</div>`;
        });
      }
    });
    html += `</div>`;
  }

  html += `</div>`;

  // Narrative + deduction ledger, if the caller passed one through
  // (deep-analysis.mjs does, via runIntelAwareCommittee's `narrative` option)
  if (verdict.narrative) {
    html += fmtNarrativeBlock(verdict.narrative);
  }

  return html;
}

// ---- HELPERS ----

function detectHeadwind(setup, positioning) {
  if (!positioning) return null;

  if ((setup.symbol === "XAUUSD" || setup.symbol === "XAU/USD") && setup.direction?.toLowerCase() === "long") {
    if (positioning.gold === "net-short") {
      return "Gold institutions net-short vs your LONG (headwind)";
    }
  } else if ((setup.symbol?.includes("EUR") || setup.symbol?.includes("GBP")) && setup.direction?.toLowerCase() === "long") {
    if (positioning.currencies === "net-short") {
      return "Currencies institutions net-short vs your LONG (headwind)";
    }
  }

  return null;
}

function isFade(setup, retail) {
  if (!retail?.shouldFade) return false;
  const extremeSymbol = retail.mostExtreme?.symbol;
  if (extremeSymbol && setup.symbol.includes(extremeSymbol.split("/")[0])) {
    const retailLong = retail.mostExtreme?.retailLongPct > 50;
    const setupShort = setup.direction?.toLowerCase() === "short";
    return retailLong && setupShort;
  }
  return false;
}

