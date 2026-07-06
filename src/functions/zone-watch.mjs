// Scheduled zone watcher — checks live price against saved trade zones and
// emails you when one is reached. Runs every 10 min, Mon–Fri, active hours.
// Winter (CST): shift hours +1.
import { checkZones } from "./lib/_zonewatch.mjs";

export const config = { schedule: "*/10 12-22 * * 1-5" };

export default async () => {
  const res = await checkZones();
  return new Response(JSON.stringify(res), {
    status: res.ok ? 200 : 500, headers: { "Content-Type": "application/json" }
  });
};
