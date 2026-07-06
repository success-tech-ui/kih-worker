// ============================================================
// KIH Position Manager
// GET  /.netlify/functions/positions?action=list
// POST /.netlify/functions/positions?action=add    { symbol, direction, entry, stop, tp1, tp2, size, ... }
// POST /.netlify/functions/positions?action=close  { symbol, price, outcome, notes }
// GET  /.netlify/functions/positions?action=history&limit=100
// ============================================================
export { default } from "./lib/_positions.mjs";
