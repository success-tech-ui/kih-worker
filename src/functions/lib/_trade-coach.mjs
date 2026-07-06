// ============================================================
// POST-TRADE COACH v1.0
//
// Compares what the system believed at ENTRY (grade, confluence score,
// actionability, top reasons — now persisted by recordTradeMeta) against
// what actually happened (exitType, pnl, r, session, hold time).
//
// Deliberately rule-based, not an LLM call: it runs on every closed trade
// for free, and every judgment it makes is traceable to a specific field
// comparison — no black box, nothing to hallucinate. The existing Claude
// daily narrative in auto-journal.mjs still runs alongside this for prose
// summary; this produces the structured "what went well / wrong" data
// that narrative can optionally draw on.
//
// Exported API:
//   buildTradeReview(row)              → single-trade review
//   buildDailyCoachSummary(rows)        → aggregated day-level coaching
// ============================================================

// ---- Single trade review ----
export function buildTradeReview(row) {
  const notes = { wentWell: [], wentWrong: [], rulesFollowed: [], rulesBroken: [] };

  const hasEntryData = row.confluenceScore != null || row.actionability != null;
  if (!hasEntryData) {
    notes.wentWrong.push("No entry-time confluence data recorded — can't compare grade to outcome for this trade.");
    return { symbol: row.symbol, ...notes, dataComplete: false };
  }

  const won = (row.pnl ?? 0) > 0;
  const scratch = (row.pnl ?? 0) === 0;

  // ---- Actionability discipline: was the trade taken on a confirmed trigger? ----
  if (row.actionability === "go") {
    notes.rulesFollowed.push("Entered on a confirmed trigger (GO), not an early guess.");
  } else if (row.actionability === "wait") {
    notes.rulesBroken.push("Entered while the system still said WAIT — no confirmed trigger yet at entry.");
  } else if (row.actionability === "avoid") {
    notes.rulesBroken.push("Entered despite an AVOID signal (conflicting/whipsaw conditions).");
  }

  // ---- Grade vs outcome ----
  const highGrade = row.grade === "A+" || row.grade === "A";
  const lowGrade = row.grade === "C" || row.grade === "B";
  if (highGrade && !won && !scratch) {
    notes.wentWrong.push(`Graded ${row.grade} (score ${row.confluenceScore ?? "?"}) but the trade lost — worth checking if the exit (${row.exitType || "unknown"}) was premature or the setup broke down after entry.`);
  } else if (highGrade && won) {
    notes.wentWell.push(`High-confluence setup (${row.grade}, ${row.confluenceScore ?? "?"}/100) played out as graded.`);
  } else if (lowGrade && won) {
    notes.wentWell.push(`Lower-graded setup (${row.grade}) still worked — not a reason to loosen standards, but worth a note if the pattern repeats.`);
  } else if (lowGrade && !won && !scratch) {
    notes.wentWell.push(`Low grade (${row.grade}) correctly predicted a difficult trade.`);
  }

  // ---- Exit quality ----
  if (row.exitType && /stop/i.test(row.exitType) && (row.holdMin ?? 0) < 15) {
    notes.wentWrong.push(`Stopped out in under 15 minutes (${row.holdMin}min) — check if the stop was placed too tight for this symbol's volatility.`);
  }
  if (row.exitType && /trail|tp/i.test(row.exitType) && won) {
    notes.wentWell.push(`Exit type "${row.exitType}" let the winner run per plan.`);
  }

  return {
    symbol: row.symbol,
    grade: row.grade,
    confluenceScore: row.confluenceScore,
    actionability: row.actionability,
    outcome: won ? "win" : scratch ? "scratch" : "loss",
    pnl: row.pnl,
    r: row.r,
    ...notes,
    dataComplete: true,
  };
}

// ---- Day-level aggregation ----
export function buildDailyCoachSummary(rows) {
  const reviews = (rows || []).map(buildTradeReview);
  const brokenRuleCount = reviews.reduce((a, r) => a + (r.rulesBroken?.length || 0), 0);
  const followedRuleCount = reviews.reduce((a, r) => a + (r.rulesFollowed?.length || 0), 0);
  const missingDataCount = reviews.filter(r => !r.dataComplete).length;

  const allWrong = reviews.flatMap(r => (r.wentWrong || []).map(w => `${r.symbol}: ${w}`));
  const allWell = reviews.flatMap(r => (r.wentWell || []).map(w => `${r.symbol}: ${w}`));

  return {
    tradeCount: reviews.length,
    brokenRuleCount,
    followedRuleCount,
    missingDataCount,
    reviews,
    highlights: { wentWell: allWell.slice(0, 5), wentWrong: allWrong.slice(0, 5) },
  };
}

// ---- HTML block for the daily journal email ----
export function fmtCoachBlock(summary) {
  if (!summary || !summary.tradeCount) return "";
  const rows = (summary.reviews || []).map(r => {
    const badge = r.outcome === "win" ? "#34d399" : r.outcome === "loss" ? "#f87171" : "#94a3b8";
    const items = [...(r.wentWell || []), ...(r.wentWrong || []), ...(r.rulesFollowed || []), ...(r.rulesBroken || [])];
    return `
      <div style="margin:6px 0;padding:8px;background:#0f0f1a;border:1px solid #2a2a42;border-radius:6px">
        <div style="font-size:12px;font-weight:700;color:${badge}">${r.symbol} — ${r.outcome?.toUpperCase() || "?"} (${r.grade || "—"}, ${r.confluenceScore ?? "?"}/100)</div>
        ${items.length ? `<ul style="margin:4px 0 0 16px;padding:0;font-size:11px;color:#c4b5fd">${items.map(i => `<li style="margin:2px 0">${i}</li>`).join("")}</ul>` : ""}
      </div>`;
  }).join("");

  return `
    <div style="margin:12px 0">
      <h4 style="margin:0 0 6px;color:#1a1a1a">🎓 Post-Trade Coach</h4>
      <div style="font-size:12px;color:#666;margin-bottom:6px">
        Rules followed: ${summary.followedRuleCount} · Rules broken: ${summary.brokenRuleCount}
        ${summary.missingDataCount ? ` · ${summary.missingDataCount} trade(s) missing entry data` : ""}
      </div>
      ${rows}
    </div>`;
}
