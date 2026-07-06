// Manage trade zones: GET to list, POST {symbol,direction,zoneLow,zoneHigh,note}
// to add, DELETE ?id= to remove. Lets you (or a routine) register the
// committee's "conditions to re-evaluate" levels as live-price alerts.
import { addZone, listZones, removeZone, checkZones } from "./lib/_zonewatch.mjs";

export default async (req) => {
  try {
    const url = new URL(req.url);
    const method = req.method.toUpperCase();
    if (method === "GET") {
      if (url.searchParams.get("check") === "1") return json(await checkZones());
      return json({ ok: true, zones: await listZones() });
    }
    if (method === "POST") {
      const body = await req.json();
      const zone = await addZone(body);
      return json({ ok: true, added: zone });
    }
    if (method === "DELETE") {
      const id = url.searchParams.get("id");
      if (!id) return json({ ok: false, error: "pass ?id=" }, 400);
      await removeZone(id);
      return json({ ok: true, removed: id });
    }
    return json({ ok: false, error: "use GET, POST, or DELETE" }, 405);
  } catch (e) {
    return json({ ok: false, error: e.message }, 500);
  }
};
function json(obj, status = 200) {
  return new Response(JSON.stringify(obj, null, 2), { status, headers: { "Content-Type": "application/json" } });
}
