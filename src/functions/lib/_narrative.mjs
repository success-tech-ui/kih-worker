// ============================================================
// NARRATIVE + DEDUCTION LEDGER ENGINE v1.0
//
// Turns the output of _confluence.mjs (scoreConfluence) into:
//   1. A plain-English institutional narrative paragraph
//   2. A "why not 100%" deduction ledger (points gained/lost, itemized)
//
// This is purely a presentation layer over data _confluence.mjs already
// computes — it does not change any score, weight, or gate. If the score
// or bias to be explained looks wrong, the fix belongs in _confluence.mjs,
// not here.
//
// Exported API:
//   buildNarrative({ confluence, regime, macroFlow, symbol }) → { paragraph, ledger }
// ============================================================

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

// Parse a detail string like "Daily: Price in bullish order block (+15)"
// or "⚠️ AMD conflict: Judas swing says Short but scan says Long (-4)"
// into { label, points }.
function parseDetailLine(line) {
  const m = line.match(/\(([+-]\d+(?:\.\d+)?)\)\s*$/);
  const points = m ? parseFloat(m[1]) : 0;
  const label = m ? line.slice(0, m.index).trim() : line.trim();
  return { label, points };
}

// ---- Build the itemized ledger: base alignment + order-flow gains/penalties ----
export function buildDeductionLedger(confluence) {
  if (!confluence) return null;

  const orderFlowDetail = confluence.orderFlow?.detail || [];
  const orderFlowBonus = confluence.orderFlow?.bonus ?? 0;
  const finalScore = confluence.score ?? 0;

  // The "base" technical-alignment score is whatever was left before the
  // order-flow layer was added — recovered by subtracting the bonus back out.
  // Note: scoreConfluence clamps the FINAL score to 0-100, so this is an
  // approximation when the raw pre-clamp value would have gone outside
  // that range (rare, only near the extremes).
  const baseScore = clamp(finalScore - orderFlowBonus, 0, 100);

  const parsed = orderFlowDetail.map(parseDetailLine);
  const gains = parsed.filter(p => p.points > 0).sort((a, b) => b.points - a.points);
  const penalties = parsed.filter(p => p.points < 0).sort((a, b) => a.points - b.points);
  const neutral = parsed.filter(p => p.points === 0); // informational, no score effect

  const totalGain = gains.reduce((s, g) => s + g.points, 0);
  const totalPenalty = penalties.reduce((s, p) => s + p.points, 0);

  return {
    baseScore: Math.round(baseScore),
    orderFlowGain: Math.round(totalGain),
    orderFlowPenalty: Math.round(totalPenalty), // negative number
    finalScore,
    gains,
    penalties,
    neutral,
    // The gap between final score and 100 — framed as "what's missing",
    // not as a literal deduction (a lot of headroom is just "signal never
    // fired", not "something went wrong").
    headroom: Math.round(100 - finalScore),
  };
}

// ---- Human-readable session/killzone phrase ----
function sessionPhrase(confluence) {
  const kz = confluence?.orderFlow?.killzone;
  if (kz?.inSilverBullet) return "inside the Silver Bullet window";
  if (kz?.inKillzone && !kz?.shouldAvoid) return `inside the ${kz.activeZones?.[0]?.name || "active"} killzone`;
  if (kz?.shouldAvoid) return "in the NY lunch chop window";
  return null;
}

// ---- Main export: build the narrative paragraph + ledger together ----
export function buildNarrative({ confluence, regime, macroFlow, symbol }) {
  if (!confluence) {
    return { paragraph: `${symbol || "This symbol"}: insufficient data to generate a narrative.`, ledger: null };
  }

  const ledger = buildDeductionLedger(confluence);
  const sym = symbol || confluence.symbol || "This asset";
  const bias = confluence.bias || "Neutral";
  const score = confluence.score ?? 0;
  const actionability = confluence.actionability || "no-trigger";

  const grade = score >= 90 ? "A+" : score >= 80 ? "A" : score >= 70 ? "B+" : score >= 55 ? "B" : "C";

  // ---- Opening clause: structural picture ----
  const htf = confluence.orderFlow?.htfTopDown;
  const structureClause = htf?.aligned
    ? `Daily and 4H market structure remain aligned ${bias === "Long" ? "bullish" : bias === "Short" ? "bearish" : ""}`
    : htf?.biasMap?.daily
      ? `Daily structure is ${htf.biasMap.daily}, with 4H showing ${htf.biasMap.h4 || "mixed"} conditions`
      : `Multi-timeframe structure is currently mixed`;

  // ---- Macro clause ----
  let macroClause = "";
  if (macroFlow?.dxy != null || macroFlow?.yield10y != null) {
    const dxyPart = macroFlow.dxy != null ? `DXY at ${macroFlow.dxy}` : null;
    const yieldPart = macroFlow.yield10y != null ? `US10Y at ${macroFlow.yield10y}%` : null;
    macroClause = [dxyPart, yieldPart].filter(Boolean).join(" and ");
  }

  // ---- Regime clause ----
  const regimeClause = regime?.name ? `The market is currently classified as ${regime.name.toLowerCase()}` : null;

  // ---- Top supporting reasons (from the gains ledger + confluence topReasons) ----
  const topGainLabels = (ledger?.gains || []).slice(0, 3).map(g => g.label.replace(/^[A-Za-z0-9]+:\s*/, ""));
  const topReasonLabels = (confluence.topReasons || []).slice(0, 2);
  const supportPhrases = [...new Set([...topGainLabels, ...topReasonLabels])].slice(0, 4);

  // ---- Session clause ----
  const sess = sessionPhrase(confluence);

  // ---- Penalty / caveat clause (why it isn't higher) ----
  const topPenalties = (ledger?.penalties || []).slice(0, 3).map(p => p.label.replace(/^⚠️\s*/, ""));

  // ---- Assemble paragraph ----
  const sentences = [];
  const article = grade.startsWith("A") ? "an" : "a";
  sentences.push(
    `${sym} receives ${article} ${grade} grade (${score}/100, ${bias}) — ${structureClause}${macroClause ? `, while ${macroClause}` : ""}.`
  );
  if (regimeClause) sentences.push(`${regimeClause}${sess ? `, and price is currently ${sess}` : ""}.`);
  else if (sess) sentences.push(`Price is currently ${sess}.`);
  if (supportPhrases.length) {
    sentences.push(`Supporting this read: ${supportPhrases.join("; ")}.`);
  }
  if (topPenalties.length) {
    sentences.push(`Working against a higher grade: ${topPenalties.join("; ")}.`);
  } else if (ledger && ledger.headroom > 10) {
    sentences.push(`No active penalties, but ${ledger.headroom} points of headroom remain unclaimed — several institutional confirmations (order block, FVG, liquidity sweep) have not yet fired.`);
  }
  const actionMap = {
    go: "This setup has a confirmed trigger and is actionable now.",
    wait: "The bias is formed but the trigger has not confirmed yet — this is a WAIT, not a GO.",
    avoid: "Conflicting signals or a whipsaw condition are present — this setup should be avoided.",
    "no-trigger": "No actionable trigger is present yet.",
  };
  sentences.push(actionMap[actionability] || actionMap["no-trigger"]);

  return { paragraph: sentences.join(" "), ledger };
}

// ---- HTML block for email digests: paragraph + itemized ledger ----
export function fmtNarrativeBlock(narrative) {
  if (!narrative) return "";
  const { paragraph, ledger } = narrative;

  const ledgerRows = (items, color) => (items || []).map(i =>
    `<div style="font-size:12px;color:${color};margin:2px 0">${i.points > 0 ? "+" : ""}${i.points} — ${i.label}</div>`
  ).join("");

  const ledgerBlock = ledger ? `
    <div style="margin-top:8px;padding:8px;background:#0f0f1a;border:1px solid #2a2a42;border-radius:6px">
      <div style="font-size:12px;color:#94a3b8;margin-bottom:4px">
        Base alignment: <strong style="color:#e2e8f0">${ledger.baseScore}</strong>
        &nbsp;·&nbsp; Order-flow gain: <strong style="color:#34d399">+${ledger.orderFlowGain}</strong>
        &nbsp;·&nbsp; Order-flow penalty: <strong style="color:#f87171">${ledger.orderFlowPenalty}</strong>
        &nbsp;·&nbsp; Final: <strong style="color:#fff">${ledger.finalScore}/100</strong>
      </div>
      ${ledgerRows(ledger.gains, "#a7f3d0")}
      ${ledgerRows(ledger.penalties, "#fecaca")}
      ${ledger.headroom > 0 ? `<div style="font-size:11px;color:#6b7280;margin-top:4px">${ledger.headroom} points of headroom not yet claimed</div>` : ""}
    </div>` : "";

  return `
    <div style="margin:10px 0;padding:10px;border-left:3px solid #7c8fa3;background:#12121e">
      <p style="font-size:13px;color:#e2e8f0;line-height:1.5;margin:0">${paragraph}</p>
      ${ledgerBlock}
    </div>`;
}
