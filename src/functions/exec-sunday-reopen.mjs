// KIH Executor — Sunday Reopen. Runs Sunday evening after the reopen
// routine drafts its FX/metals report, places those setups on demo.
// Schedule: Sunday 22:45 UTC = 5:45 PM CST (after 5:05 Deep TA + routine).
// ⏰ Winter: "45 23 * * 0".
import { runExecutor } from "./read-draft-execute.mjs";

export const config = { schedule: "30 23 * * 0" };  // Sun 23:30 UTC = 6:30 PM CST (after 5:45 scan, 5:50 Deep TA, ~6:00 routine). ⏰ Winter: "30 0 * * 1"

export default async (req) => runExecutor(req);
