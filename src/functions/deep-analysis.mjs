// ============================================================
// DEEP ANALYSIS WITH REGIME DETECTION (v4.0 UPGRADE)
// Integrated regime classification before committee review
// ============================================================

import { analyzeSymbol } from "./lib/_ta.mjs";
import { buildSetup } from "./lib/_scan-core.mjs";
import { runIntelAwareCommittee } from "./lib/_intel-committee.mjs";
import { classifyRegime, getAdjustedFilters, applyRegimeToCommitteeReview } from "./lib/_regime-detector.mjs";
import { sendEmail } from "./lib/_notify.mjs";
import { getAdaptiveWeights, explainWeights } from "./lib/_adaptive-weights.mjs";
import { getMacroFlow } from "./lib/_macro-flow.mjs";
import { ASSET_LOOKUP } from "./lib/_assets.mjs";
import { scoreConfluence } from "./lib/_confluence.mjs";
import { buildNarrative, fmtNarrativeBlock } from "./lib/_narrative.mjs";

export default async (req, context) => {
  // Parse symbols from query parameter (can come from URL query string)
  let rawSymbols = req.query?.symbols || req.url?.split('symbols=')[1]?.split('&')[0] || "XAU/USD";
  
  // Decode if URL-encoded
  if (rawSymbols && rawSymbols.includes('%')) {
    rawSymbols = decodeURIComponent(rawSymbols);
  }
  
  // Parse into array
  const symbolList = Array.isArray(rawSymbols) 
    ? rawSymbols 
    : String(rawSymbols).split(",").map(s => s.trim()).filter(Boolean);
  
  const email = req.query?.email || "yes";
  const doEmail = email !== "no";
  const debug = req.query?.debug || "no";
  const showDebug = debug === "yes";

  // Log for debugging
  console.log(`[deep-analysis] Raw symbols: ${rawSymbols}, Parsed: ${JSON.stringify(symbolList)}`);

  // Validate symbols against ASSET_LOOKUP (same as scan-now)
  const validatedSymbols = symbolList.filter(s => {
    const valid = !!ASSET_LOOKUP[s];
    if (!valid) console.log(`[deep-analysis] Symbol rejected: "${s}"`);
    return valid;
  }).slice(0, 20);
  
  if (!validatedSymbols.length) {
    const errorMsg = `No valid symbols. Received: ${JSON.stringify(symbolList)}, Lookup has: ${Object.keys(ASSET_LOOKUP).slice(0, 5).join(", ")}...`;
    console.log(`[deep-analysis] ERROR: ${errorMsg}`);
    return new Response(
      JSON.stringify({ 
        ok: false, 
        error: errorMsg
      }),
      { status: 400, headers: { "Content-Type": "application/json" } }
    );
  }

  console.log(`[deep-analysis] Valid symbols: ${JSON.stringify(validatedSymbols)}`);

  try {
    // ====================================================================
    // STEP 0: FETCH MACRO FLOW + ADAPTIVE WEIGHTS (v4.1 UPGRADE)
    // These are session-level — computed once for all symbols
    // ====================================================================
    const [macroFlow, adaptiveWeightResult] = await Promise.all([
      getMacroFlow().catch(() => null),
      getAdaptiveWeights({ regime: null }).catch(() => null),
    ]);

    // ====================================================================
    // STEP 1: LOAD TECHNICAL DATA FOR ALL SYMBOLS
    // ====================================================================
    const results = [];
    console.log(`[deep-analysis] Starting analysis for ${validatedSymbols.length} valid symbols: ${JSON.stringify(validatedSymbols)}`);
    
    for (const symbol of validatedSymbols) {
      console.log(`[deep-analysis] Analyzing symbol: ${symbol}`);
      const ta = await analyzeSymbol(symbol);
      console.log(`[deep-analysis] analyzeSymbol returned for ${symbol}:`, { 
        hasData: !!ta, 
        hasTimeframes: !!ta?.timeframes,
        timeframeCount: ta?.timeframes ? Object.keys(ta.timeframes).length : 0,
        price: ta?.price,
        timeframeKeys: ta?.timeframes ? Object.keys(ta.timeframes) : []
      });
      
      // Accept any ta that has at least some timeframe data
      // (price might be missing due to API issues, but timeframes with errors are still useful)
      if (!ta || (!ta.price && (!ta.timeframes || Object.keys(ta.timeframes).length === 0))) {
        console.log(`[deep-analysis] SKIP ${symbol}: no price and no timeframe data`);
        // Add delay before next symbol
        if (validatedSymbols.indexOf(symbol) < validatedSymbols.length - 1) {
          await new Promise(r => setTimeout(r, 500));
        }
        continue;
      }

      console.log(`[deep-analysis] ACCEPTED ${symbol} - proceeding with analysis (price: ${ta.price || 'missing but has timeframes'})`);

      try {
        // Build setup with TA data
        const setup = buildSetup(symbol, { price: ta.price }, { rates: {} }, ta);
        if (!setup) {
          console.log(`[deep-analysis] SKIP ${symbol}: buildSetup returned null/false`);
          continue;
        }
        console.log(`[deep-analysis] Setup built for ${symbol}`);

        // Score confluence — this previously never ran in deep-analysis.
        // scoreConfluence() is the same engine validateAllSetups() uses for
        // the scan-board emails; deep-analysis called buildSetup() directly
        // and skipped it, so the Deep TA email the committee reads never
        // carried the order-flow score/bonus breakdown or actionability verdict.
        // Wiring it in here is additive — no scoring logic changes.
        let confluenceResult = null;
        try {
          confluenceResult = scoreConfluence(ta, setup.direction || null);
        } catch (e) {
          console.log(`[deep-analysis] scoreConfluence failed for ${symbol}: ${e.message}`);
        }

        // Detect market regime
        const regime = classifyRegime(ta, macroFlow, null);
        const regimeType = regime?.detectedRegime?.id || 'uncertain';
        console.log(`[deep-analysis] Regime for ${symbol}: ${regimeType}`);

        // Build the plain-English narrative + deduction ledger BEFORE the
        // committee runs, so the committee gate (and the Cowork committee
        // reading the email downstream) both see the same explanation —
        // not just a bare score.
        const narrative = buildNarrative({
          confluence: confluenceResult,
          regime: regime?.detectedRegime || null,
          macroFlow,
          symbol,
        });

        // Run committee — now fed the confluence score/actionability and
        // narrative, which previously never reached this function at all.
        const committeeVerdict = await runIntelAwareCommittee(setup, {
          regime: regime?.detectedRegime,
          confluence: confluenceResult,
          narrative,
          DEBUG: showDebug === true
        });
        const verdictText = committeeVerdict?.summary?.verdict || 'INSUFFICIENT_DATA';
        console.log(`[deep-analysis] Committee for ${symbol}: ${verdictText}`);

        // Validate order-flow fields
        const orderFlowFieldsValid = validateOrderFlowFields(ta);

        // Get adaptive weights
        const symbolWeights = adaptiveWeightResult
          ? { ...adaptiveWeightResult, contextApplied: { regime: regime?.type } }
          : null;

        // Add to results
        results.push({
          symbol,
          price: ta?.price,
          ta: ta, // Include full technical analysis data
          regime: regime?.detectedRegime || { id: 'uncertain' },
          regimeConfidence: regime?.confidence || 0,
          setup: { ...setup, confluenceScore: confluenceResult?.score ?? null },
          confluence: confluenceResult,
          narrative,
          committee: committeeVerdict,
          orderFlowValidation: orderFlowFieldsValid,
          macroFlow: macroFlow ? {
            macroRegime: macroFlow.macroRegime,
            dxy: macroFlow.dxy,
            yield10y: macroFlow.yield10y,
            equity: macroFlow.equity,
            vix: macroFlow.vix,
            oil: macroFlow.oil,
          } : null,
          adaptiveWeights: symbolWeights ? {
            source: symbolWeights.source,
            sampleSize: symbolWeights.sampleSize,
            weightExplanation: explainWeights(symbolWeights.weights, symbolWeights.updateLog || {}),
          } : null,
          timestamp: new Date().toISOString()
        });
        
        console.log(`[deep-analysis] RESULT ADDED for ${symbol}`);
        
        // Add delay before next symbol (500ms to space out API calls)
        if (validatedSymbols.indexOf(symbol) < validatedSymbols.length - 1) {
          await new Promise(r => setTimeout(r, 500));
        }
        
      } catch (symbolError) {
        console.log(`[deep-analysis] ERROR processing ${symbol}:`, symbolError.message, symbolError.stack);
        // Add delay even on error
        if (validatedSymbols.indexOf(symbol) < validatedSymbols.length - 1) {
          await new Promise(r => setTimeout(r, 500));
        }
        continue;
      }
    }

    if (!results.length) {
      console.log(`[deep-analysis] FAILED: No results collected. Tried ${validatedSymbols.length} symbols.`);
      console.log(`[deep-analysis] Results array is empty - likely all symbols failed analyzeSymbol`);
      return new Response(
        JSON.stringify({ 
          ok: false, 
          error: `No valid symbols to analyze. Attempted ${validatedSymbols.length} symbols but all failed technical analysis.` 
        }),
        { status: 400, headers: { "Content-Type": "application/json" } }
      );
    }
    
    console.log(`[deep-analysis] SUCCESS: Collected ${results.length} results from ${validatedSymbols.length} symbols`);
    
    // Log timeframe details for first result
    if (results.length > 0) {
      const firstResult = results[0];
      console.log(`[deep-analysis] First result (${firstResult.symbol}) timeframe details:`, 
        Object.entries(firstResult.setup?.timeframes || {}).slice(0, 3).map(([k, v]) => ({
          key: k,
          hasError: !!v?.error,
          error: v?.error
        }))
      );
    }

    // ====================================================================
    // STEP 4: SEND EMAIL IF REQUESTED
    // ====================================================================
    console.log(`[deep-analysis] Email flag: doEmail=${doEmail}, results count=${results.length}`);
    
    if (doEmail && results.length > 0) {
      try {
        console.log(`[deep-analysis] Attempting to send email with ${results.length} results`);
        const subject = `KIH Pro7 v4.0 Deep Analysis - ${new Date().toLocaleString()}`;
        const html = formatAnalysisEmail(results);
        const emailResult = await sendEmail(subject, html);
        console.log(`[deep-analysis] Email sent successfully:`, emailResult);
      } catch (emailErr) {
        console.error(`[deep-analysis] Email failed:`, emailErr.message);
      }
    } else if (!doEmail) {
      console.log(`[deep-analysis] Email disabled (doEmail=false)`);
    } else if (results.length === 0) {
      console.log(`[deep-analysis] No results to email`);
    }

    return new Response(
      JSON.stringify({ ok: true, count: results.length, results }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );

  } catch (error) {
    console.error("Deep analysis error:", error);
    return new Response(
      JSON.stringify({ ok: false, error: error.message }),
      { status: 500, headers: { "Content-Type": "application/json" } }
    );
  }
};

// ============================================================
// HELPER FUNCTIONS
// ============================================================

function validateOrderFlowFields(results) {
  if (!results) return { valid: false, missingFields: ["all"], reason: "No data" };

  const requiredFields = [
    'orderBlocks',
    'fairValueGaps',
    'liquiditySweeps',
    'htfTopDown'
  ];

  const missingFields = requiredFields.filter(field => !results[field]);
  
  return {
    valid: missingFields.length === 0,
    missingFields: missingFields,
    timestamp: new Date().toISOString()
  };
}

function formatAnalysisEmail(results) {
  if (!results || !Array.isArray(results)) return "<p>No analysis results</p>";

  const formatNumber = (val, decimals = 2) => {
    if (val === undefined || val === null) return '—';
    const num = typeof val === 'number' ? val : parseFloat(val);
    return isNaN(num) ? '—' : num.toFixed(decimals);
  };

  const formatTimeframe = (tf, key) => {
    if (!tf) return '';
    const error = tf.error ? `<p style="color:#d9534f;"><strong>❌ ERROR:</strong> ${tf.error}</p>` : '';
    if (error) return `<div style="margin-left: 20px; border-left: 2px solid #d9534f; padding-left: 10px;">${error}</div>`;
    
    // Only show fields that have data
    const fields = [];
    if (tf.trend) fields.push(`<p>Trend: ${tf.trend}</p>`);
    if (tf.rsi !== undefined && tf.rsi !== null) fields.push(`<p>RSI: ${formatNumber(tf.rsi, 2)}</p>`);
    if (tf.macd !== undefined && tf.macd !== null) fields.push(`<p>MACD: ${formatNumber(tf.macd, 5)}</p>`);
    if (tf.adx !== undefined && tf.adx !== null) fields.push(`<p>ADX: ${formatNumber(tf.adx, 2)}</p>`);
    if (tf.bollingerBands) fields.push(`<p>Bollinger: ${tf.bollingerBands}</p>`);
    if (tf.ema) fields.push(`<p>EMA 20/50/200: ${tf.ema}</p>`);
    if (tf.volume !== undefined && tf.volume !== null) fields.push(`<p>Volume: ${formatNumber(tf.volume, 2)}</p>`);
    if (tf.atr !== undefined && tf.atr !== null) fields.push(`<p>ATR: ${formatNumber(tf.atr, 5)}</p>`);
    
    if (fields.length === 0) return '<p style="color:#999;"><em>No data available for this timeframe</em></p>';
    
    return `
      <div style="margin-left: 20px; border-left: 2px solid #ddd; padding-left: 10px;">
        <p><strong>${tf.label || key}</strong></p>
        ${fields.join('')}
      </div>
    `;
  };

  return `
    <div style="font-family: Arial, sans-serif; color: #333; line-height: 1.6;">
      <h2 style="color: #1a1a1a;">KIH Pro7 v4.1 Deep Technical Analysis</h2>
      <p><strong>Time:</strong> ${new Date().toLocaleString()}</p>
      <p><strong>Symbols Analyzed:</strong> ${results.length}</p>
      
      ${results.map(r => `
        <hr style="margin: 20px 0; border: none; border-top: 2px solid #ddd;">
        
        <h3 style="color: #1a1a1a;">${r.symbol} @ ${formatNumber(r.price, 5)}</h3>
        
        <!-- Macro Context -->
        ${r.macroFlow && (r.macroFlow.dxy || r.macroFlow.yield10y) ? `
          <p style="font-size: 12px; color: #666;">
            <strong>Macro context:</strong> DXY ${formatNumber(r.macroFlow.dxy, 2)} · 
            US10Y ${formatNumber(r.macroFlow.yield10y, 3)}%
          </p>
        ` : ''}
        
        <!-- Regime & Committee -->
        <p>
          <strong>Regime:</strong> ${r.regime?.id || 'uncertain'} (${formatNumber(r.regimeConfidence, 0)}% confidence) · 
          <strong>Committee:</strong> ${r.committee?.summary?.verdict || 'INSUFFICIENT_DATA'}
        </p>
        
        <!-- Confluence Score -->
        ${r.confluence ? `
          <p><strong>Confluence:</strong> ${r.confluence.score}/100 · ${r.confluence.bias} · ${r.confluence.actionability?.toUpperCase() || 'NO-TRIGGER'}</p>
        ` : ''}

        <!-- Narrative + Deduction Ledger (v4.5) -->
        ${r.narrative ? fmtNarrativeBlock(r.narrative) : ''}
        
        <!-- Order-Flow Signals -->
        ${r.ta?.htfTopDown ? `
          <p><strong>📐 Order-Flow Signals:</strong> 
            ${typeof r.ta.htfTopDown === 'string' ? r.ta.htfTopDown : JSON.stringify(r.ta.htfTopDown)}
          </p>
        ` : ''}
        
        <!-- Filter Status -->
        ${r.committee?.gates && r.committee.gates.length > 0 ? `
          <p><strong>Filter Status:</strong> ${r.committee.gates.length} gate${r.committee.gates.length !== 1 ? 's' : ''}</p>
          <div style="margin-left: 20px; font-size: 12px;">
            ${r.committee.gates.map(g => {
              const icon = g.status === 'pass' ? '✅' : g.status === 'pass-with-caution' ? '⚠️' : '❌';
              const details = g.condition || g.reason || '';
              return `<p>${icon} ${g.name || 'Gate'}: ${g.status}${details ? ` (${details})` : ''}</p>`;
            }).join('')}
          </div>
        ` : ''}
        
        <!-- Timeframes -->
        <h4 style="margin-top: 15px; color: #1a1a1a;">Technical Analysis by Timeframe</h4>
        ${r.ta?.timeframes ? Object.entries(r.ta.timeframes).map(([key, tf]) => 
          formatTimeframe(tf, key)
        ).join('') : '<p>No timeframe data available</p>'}
        
        <!-- Status -->
        <p style="margin-top: 15px; font-weight: bold;">
          ${r.committee?.summary?.verdict === 'ACCEPT' ? '✅ ACCEPT' : 
            r.committee?.summary?.verdict === 'CONFIRM' ? '⚠️ CONFIRM' : 
            '❌ REJECT'}
          ${r.committee?.summary?.verdict === 'REJECT' ? ` — Score below minimum 55` : ''}
        </p>
      `).join('')}
      
      <hr style="margin-top: 20px; border: none; border-top: 2px solid #ddd;">
      <p style="font-size: 11px; color: #999;">
        Computed from Twelve Data OHLC · Real indicators from live candles · Not financial advice
      </p>
    </div>
  `;
}
