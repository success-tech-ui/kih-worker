// ============================================================
// KIH Backtest Function
// GET /.netlify/functions/backtest?symbol=XAU/USD&bars=500
// GET /.netlify/functions/backtest?action=stats&symbol=XAU/USD
// GET /.netlify/functions/backtest?action=training
// POST { symbol, bars, fromDate, toDate, saveResults }
// ============================================================
export { default } from "./lib/_backtest.mjs";

