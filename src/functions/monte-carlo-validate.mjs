// ============================================================
// MONTE CARLO VALIDATION (Scheduled Friday 6 PM UTC)
// Runs 5000 simulations to validate system robustness
// ============================================================

import { runFullValidationSuite } from "./lib/_monte-carlo.mjs";
import { sendEmail } from "./lib/_notify.mjs";

// Netlify scheduled function (Friday 6 PM UTC = 18:00 UTC)
export const config = {
  schedule: "0 18 * * 5", // Friday 18:00 UTC
};

export default async () => {
  console.log("[MONTE CARLO VALIDATION] Starting...", new Date().toISOString());

  try {
    // ====================================================================
    // RUN FULL VALIDATION SUITE
    // ====================================================================
    const validation = await runFullValidationSuite();

    if (!validation.ok) {
      console.warn("[MONTE CARLO] Validation skipped:", validation.message);
      await sendEmail(
        "⚠️ Monte Carlo Validation Skipped",
        `<p>${validation.message}</p><p>Need ${validation.message.tradesNeeded || 50} closed trades.</p>`
      );
      return { ok: false, reason: validation.error };
    }

    // ====================================================================
    // FORMAT REPORT
    // ====================================================================
    const report = formatValidationReport(validation);

    // ====================================================================
    // SEND EMAIL
    // ====================================================================
    await sendEmail(
      "📊 Weekly Monte Carlo Validation Report",
      report
    );

    console.log("[MONTE CARLO VALIDATION] Complete", {
      riskOfRuin: validation.baselineStatistics.riskOfRuin,
      profitFactor: validation.baselineStatistics.profitFactor,
      status: validation.overallRecommendation.status,
    });

    // ====================================================================
    // RETURN RESULT
    // ====================================================================
    return {
      ok: true,
      timestamp: new Date().toISOString(),
      validation: validation.overallRecommendation,
      stats: {
        riskOfRuin: validation.baselineStatistics,
        monteCarloAnalysis: validation.monteCarloAnalysis,
        overfitRisk: validation.walkForwardAnalysis.overfitRisk,
      },
    };
  } catch (e) {
    console.error("[MONTE CARLO ERROR]", e);
    await sendEmail(
      "❌ Monte Carlo Validation Failed",
      `<p>Error: ${e.message}</p>`
    );
    return { ok: false, error: e.message };
  }
};

// ====================================================================
// FORMAT REPORT FOR EMAIL
// ====================================================================

function formatValidationReport(validation) {
  const stats = validation.baselineStatistics;
  const mcStats = validation.monteCarloAnalysis;
  const setupStats = validation.setupAnalysis;

  const riskLevel = parseFloat(mcStats.riskOfRuin) > 10 ? "🔴 HIGH" : 
                    parseFloat(mcStats.riskOfRuin) > 5 ? "🟡 MODERATE" : "🟢 LOW";

  let html = `
    <h2>📊 Weekly Monte Carlo Validation Report</h2>
    <p><strong>Date:</strong> ${new Date().toISOString().split('T')[0]}</p>
    
    <h3>📈 Baseline Statistics</h3>
    <table style="border-collapse: collapse; width: 100%;">
      <tr style="background-color: #f0f0f0;">
        <td><strong>Total Closed Trades:</strong></td>
        <td>${stats.totalTrades}</td>
      </tr>
      <tr>
        <td><strong>Total P&L:</strong></td>
        <td>$${parseFloat(stats.totalPnl).toFixed(2)}</td>
      </tr>
      <tr>
        <td><strong>Win Rate:</strong></td>
        <td>${stats.winRate}</td>
      </tr>
      <tr>
        <td><strong>Profit Factor:</strong></td>
        <td>${stats.profitFactor}</td>
      </tr>
      <tr>
        <td><strong>Expectancy:</strong></td>
        <td>$${stats.expectancy}</td>
      </tr>
    </table>

    <h3>🎲 Monte Carlo Analysis (5,000 Simulations)</h3>
    <table style="border-collapse: collapse; width: 100%;">
      <tr style="background-color: #f0f0f0;">
        <td><strong>Risk of Ruin:</strong></td>
        <td>${riskLevel} ${mcStats.riskOfRuin}</td>
      </tr>
      <tr>
        <td><strong>Avg Final Equity:</strong></td>
        <td>$${mcStats.avgFinalEquity}</td>
      </tr>
      <tr>
        <td><strong>Worst Case:</strong></td>
        <td>$${mcStats.worstCase}</td>
      </tr>
      <tr>
        <td><strong>Best Case:</strong></td>
        <td>$${mcStats.bestCase}</td>
      </tr>
      <tr>
        <td><strong>95th Percentile Drawdown:</strong></td>
        <td>${mcStats.percentile95Drawdown}</td>
      </tr>
      <tr>
        <td><strong>99th Percentile Drawdown:</strong></td>
        <td>${mcStats.percentile99Drawdown}</td>
      </tr>
    </table>

    <h3>⚙️ Setup Performance Analysis</h3>
  `;

  // Add setup recommendations
  for (const [setup, data] of Object.entries(setupStats)) {
    const color = data.profitFactor >= 1.5 ? "green" : 
                  data.profitFactor >= 1.0 ? "blue" : "red";
    const icon = data.profitFactor >= 1.5 ? "✅" : 
                 data.profitFactor >= 1.0 ? "⚠️" : "❌";

    html += `
      <p style="margin: 10px 0; padding: 10px; background-color: #f9f9f9; border-left: 4px solid ${color};">
        <strong>${icon} ${setup}</strong><br>
        Trades: ${data.tradeCount} | Win Rate: ${(data.stats.winRate).toFixed(1)}% | PF: ${data.stats.profitFactor}<br>
        <em>${data.recommendation}</em>
      </p>
    `;
  }

  html += `
    <h3>🎯 Overall Recommendation</h3>
    <p><strong>Status:</strong> ${validation.overallRecommendation.status.toUpperCase()}</p>
    <ul>
  `;

  for (const strength of validation.overallRecommendation.strengths) {
    html += `<li style="color: green;">${strength}</li>`;
  }

  for (const issue of validation.overallRecommendation.issues) {
    html += `<li style="color: red;">${issue}</li>`;
  }

  html += `
    </ul>
    <p><strong>System Ready for Live Trading:</strong> ${validation.overallRecommendation.systemReady ? "✅ YES" : "❌ NO - FIX ISSUES FIRST"}</p>

    <hr>
    <p style="font-size: 12px; color: #666;">
      This report was automatically generated by the Monte Carlo Validation Engine.
      Next report: ${getNextFriday()}
    </p>
  `;

  return html;
}

function getNextFriday() {
  const today = new Date();
  const daysUntilFriday = (5 - today.getDay() + 7) % 7 || 7;
  const nextFriday = new Date(today.getTime() + daysUntilFriday * 24 * 60 * 60 * 1000);
  return nextFriday.toISOString().split('T')[0];
}
