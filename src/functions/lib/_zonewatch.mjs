// Zone Watch — stores "conditions to re-evaluate" trade zones (from committee
// SKIP reports that identify a future setup), then alerts when live price
// enters a zone so you can re-run the committee at the right moment.
import { getQuote } from "./_scan-core.mjs";
import { sendEmail } from "./_notify.mjs";

import { getStore } from "../../shims/blobs-kv-shim.mjs";
const STORE = "kih-zonewatch";
async function store() {
  return getStore(STORE);
}

// A watch = { id, symbol, direction, zoneLow, zoneHigh, note, createdAt, triggeredAt }
export async function addZone({ symbol, direction, zoneLow, zoneHigh, note }) {
  const s = await store();
  const id = `${symbol.replace(/\W/g,"")}_${Date.now()}`;
  const zone = { id, symbol, direction, zoneLow: Number(zoneLow), zoneHigh: Number(zoneHigh),
    note: note || "", createdAt: new Date().toISOString(), triggeredAt: null };
  await s.setJSON(id, zone);
  return zone;
}

export async function listZones() {
  const s = await store();
  const { blobs } = await s.list();
  const out = [];
  for (const b of blobs) { const z = await s.get(b.key, { type: "json" }); if (z) out.push(z); }
  return out;
}

export async function removeZone(id) {
  const s = await store();
  await s.delete(id);
}

// Check every active zone against live price; alert + mark when price enters.
export async function checkZones() {
  const zones = await listZones();
  if (!zones.length) return { ok: true, checked: 0, triggered: 0 };
  let triggered = 0;
  const results = [];
  // de-dupe symbols so we fetch each quote once
  const symbols = [...new Set(zones.map(z => z.symbol))];
  const prices = {};
  for (const sym of symbols) {
    try { const q = await getQuote(sym); prices[sym] = q?.price ?? q?.close ?? null; } catch { prices[sym] = null; }
  }
  for (const z of zones) {
    if (z.triggeredAt) continue; // already alerted; leave it until user clears
    const px = prices[z.symbol];
    if (px == null) { results.push({ id: z.id, symbol: z.symbol, status: "no-price" }); continue; }
    const lo = Math.min(z.zoneLow, z.zoneHigh), hi = Math.max(z.zoneLow, z.zoneHigh);
    const inZone = px >= lo && px <= hi;
    if (inZone) {
      triggered++;
      const s = await store();
      z.triggeredAt = new Date().toISOString();
      await s.setJSON(z.id, z);

      // AUTO-RUN the fresh analysis for this symbol the moment the zone is hit,
      // so the in-zone scan + Deep TA are waiting for the committee immediately.
      let autoRan = false;
      try {
        const { runScan } = await import("./_scan-core.mjs");
        if (typeof runScan === "function") await runScan({ label: `Zone-Trigger ${z.symbol}` });
        const deepMod = await import("../deep-analysis.mjs").catch(() => null);
        if (deepMod && typeof deepMod.runDeepAnalysis === "function") {
          await deepMod.runDeepAnalysis({ symbols: [z.symbol], doEmail: true });
        }
        autoRan = true;
      } catch (e) { autoRan = `partial: ${e.message}`; }

      await sendEmail(
        `<div style="font-family:Arial">
          <h2 style="color:#C8922E">🎯 Zone reached — ${z.symbol} ${z.direction}</h2>
          <p>Price <b>${px}</b> has entered your watch zone <b>${lo}–${hi}</b>.</p>
          <p>${z.note ? z.note : ""}</p>
          <p><b>Fresh scan + Deep TA auto-triggered:</b> ${autoRan === true ? "✓ running now — the committee will have current in-zone data." : autoRan}</p>
          <p style="color:#555">The committee (in Cowork) will analyze this fresh data on its next run. This alert means the zone was reached and current data is being gathered — it does NOT mean the setup is confirmed. The committee still decides GO vs SKIP.</p>
        </div>`,
        `🎯 ${z.symbol} ${z.direction} zone reached (${px}) — fresh analysis auto-running`
      );
      results.push({ id: z.id, symbol: z.symbol, status: "TRIGGERED", price: px, autoRan });
    } else {
      const dist = px < lo ? lo - px : px - hi;
      results.push({ id: z.id, symbol: z.symbol, status: "watching", price: px, distanceToZone: +dist.toFixed(2) });
    }
  }
  return { ok: true, checked: zones.length, triggered, results };
}
