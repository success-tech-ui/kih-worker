// ============================================================
// WEEKLY PERFORMANCE REPORT (Scheduled Friday 5 PM UTC)
// Auto-generates optimization recommendations
// ============================================================

import { generateWeeklyReport, getAutoAdjustmentRecommendations } from "./lib/_performance-analytics.mjs";
import { sendEmail } from "./lib/_notify.mjs";

// Netlify scheduled function (Friday 5 PM UTC = 17:00 UTC)
export const config = {
  schedule: "0 17 * * 5", // Friday 17:00 UTC
};

export default async () => {
  console.log("[WEEKLY ANALYTICS] Starting...", new Date().toISOString());

  try {
    // ====================================================================
    // GENERATE REPORT
    // ====================================================================
    const report = await generateWeeklyReport();

    if (!report.performance) {
      console.warn("[WEEKLY ANALYTICS] Insufficient data");
      await sendEmail(
        "⚠️ Weekly Analytics Skipped",
        "<p>Need more trade history. Continue trading...</p>"
      );
      return { ok: false, reason: "insufficient_data" };
    }

    // ====================================================================
    // FORMAT EMAIL
    // ====================================================================
    const emailBody = formatWeeklyReport(report);

    // ====================================================================
    // SEND EMAIL WITH RECOMMENDATIONS
    // ====================================================================
    await sendEmail(
      "📊 Weekly Performance Report & Recommendations",
      emailBody
    );

    console.log("[WEEKLY ANALYTICS] Complete", {
      tradeCount: report.allTimeTradeCount,
      recommendations: report.nextSteps.length,
    });

    // ====================================================================
    // RETURN RESULT
    // ====================================================================
    return {
      ok: true,
      timestamp: new Date().toISOString(),
      tradeCount: report.allTimeTradeCount,
      recommendations: report.recommendations,
      nextSteps: report.nextSteps,
    };
  } catch (e) {
    console.error("[WEEKLY ANALYTICS ERROR]", e);
    await sendEmail(
      "❌ Weekly Analytics Failed",
      `<p>Error: ${e.message}</p>`
    );
    return { ok: false, error: e.message };
  }
};

// ====================================================================
// FORMAT REPORT FOR EMAIL
// ====================================================================

function formatWeeklyReport(report) {
  let html = `
    <h2>📊 Weekly Performance Report</h2>
    <p><strong>Week of:</strong> ${report.period}</p>
    <p><strong>Total Trades (All Time):</strong> ${report.allTimeTradeCount}</p>
    <p><strong>Trades This Week:</strong> ${report.weeklyTradeCount}</p>

    <hr>

    <h3>🎯 Performance by Setup Type</h3>
  `;

  // Setup analysis
  for (const [setup, stats] of Object.entries(report.performance.bySetup || {})) {
    const color = stats.profitFactor >= 1.5 ? "green" :
                  stats.profitFactor >= 1.0 ? "blue" : "red";
    
    html += `
      <div style="margin: 10px 0; padding: 10px; background-color: #f9f9f9; border-left: 4px solid ${color};">
        <strong>${setup}</strong><br>
        Trades: ${stats.tradeCount} | Win Rate: ${stats.winRate}% | PF: ${stats.profitFactor}<br>
        <em>${stats.recommendation}</em>
      </div>
    `;
  }

  // Session analysis
  html += `
    <h3>⏰ Performance by Session</h3>
  `;

  for (const [session, stats] of Object.entries(report.performance.bySession || {})) {
    const isEmoji = stats.recommendation.includes("✅") ? "🟢" :
                    stats.recommendation.includes("🔶") ? "🟡" : "🔴";

    html += `
      <div style="margin: 10px 0; padding: 10px; background-color: #f9f9f9;">
        ${isEmoji} <strong>${stats.sessionName}</strong><br>
        Trades: ${stats.tradeCount} | Win Rate: ${stats.winRate}% | P&L: $${stats.totalPnl}<br>
        <em>${stats.recommendation}</em>
      </div>
    `;
  }

  // Asset analysis
  html += `
    <h3>📈 Performance by Asset</h3>
    <table style="border-collapse: collapse; width: 100%;">
      <tr style="background-color: #f0f0f0;">
        <th style="padding: 8px; text-align: left;">Asset</th>
        <th style="padding: 8px;">Trades</th>
        <th style="padding: 8px;">Win Rate</th>
        <th style="padding: 8px;">P&L</th>
        <th style="padding: 8px;">Performance</th>
      </tr>
  `;

  for (const [asset, stats] of Object.entries(report.performance.byAsset || {})) {
    html += `
      <tr>
        <td style="padding: 8px; border-bottom: 1px solid #ddd;"><strong>${asset}</strong></td>
        <td style="padding: 8px; border-bottom: 1px solid #ddd;">${stats.tradeCount}</td>
        <td style="padding: 8px; border-bottom: 1px solid #ddd;">${stats.winRate}%</td>
        <td style="padding: 8px; border-bottom: 1px solid #ddd;">$${stats.totalPnl}</td>
        <td style="padding: 8px; border-bottom: 1px solid #ddd;">
          ${stats.performance === "strong" ? "✅" : stats.performance === "solid" ? "⚠️" : "❌"}
        </td>
      </tr>
    `;
  }

  html += `</table>`;

  // Trending techniques
  if (report.trendingTechniques && report.trendingTechniques.length > 0) {
    html += `
      <h3>🔥 What's Working This Month</h3>
      <ul>
    `;

    for (const technique of report.trendingTechniques) {
      html += `<li>${technique.name}: PF ${technique.profitFactor} (${technique.reason})</li>`;
    }

    html += `</ul>`;
  }

  // Recommendations
  if (report.recommendations && Object.keys(report.recommendations).length > 0) {
    html += `
      <h3>✅ Recommended Changes for Next Week</h3>
      <ul>
    `;

    // Setup weight changes
    for (const [setup, change] of Object.entries(report.recommendations.setupWeights || {})) {
      if (change.action === "DISABLE") {
        html += `<li>❌ <strong>DISABLE:</strong> "${setup}" (unprofitable)</li>`;
      } else if (change.action === "INCREASE_WEIGHT") {
        html += `<li>✅ <strong>INCREASE:</strong> "${setup}" by ${change.weight}x (strong performer)</li>`;
      } else if (change.action === "REDUCE_WEIGHT") {
        html += `<li>⚠️ <strong>REDUCE:</strong> "${setup}" to ${change.weight}x (marginal performance)</li>`;
      }
    }

    // Session focus
    if (report.recommendations.sessionPreference) {
      html += `
        <li>📅 <strong>FOCUS:</strong> Trade only during ${report.recommendations.sessionPreference.bestSession} session (best PF: ${report.recommendations.sessionPreference.profitFactor})</li>
      `;
    }

    // Asset focus
    for (const asset of report.recommendations.assetFocus || []) {
      html += `<li>📊 <strong>PRIORITIZE:</strong> ${asset.asset} (strong: ${asset.strength})</li>`;
    }

    // Patterns
    for (const pattern of report.recommendations.disablePatterns || []) {
      html += `<li>❌ <strong>DISABLE PATTERN:</strong> ${pattern}</li>`;
    }

    for (const pattern of report.recommendations.prioritizePatterns || []) {
      html += `<li>✅ <strong>PRIORITIZE PATTERN:</strong> ${pattern}</li>`;
    }

    html += `</ul>`;
  }

  // Action items
  if (report.nextSteps && report.nextSteps.length > 0) {
    html += `
      <h3>📋 Action Items</h3>
      <ol>
    `;

    for (const step of report.nextSteps) {
      html += `<li>${step}</li>`;
    }

    html += `</ol>`;
  }

  html += `
    <hr>
    <p style="font-size: 12px; color: #666;">
      <strong>Next Steps:</strong> Review these recommendations and approve/reject changes by Monday morning.
      System will load approved changes for Monday's trading.
    </p>
    <p style="font-size: 12px; color: #666;">
      This report was automatically generated. Next report: ${getNextFriday()}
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
