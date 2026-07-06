// KIH Executor — Weekend Crypto. Runs Sat + Sun after the weekend
// routine drafts its report, places the crypto setups on demo.
// Schedule: Sat + Sun 14:00 UTC = 9:00 AM CST (after the 8:05 Deep TA
// and the ~8:30 weekend routine). ⏰ Winter: "0 15 * * 6,0".
import { runExecutor } from "./read-draft-execute.mjs";

export const config = { schedule: "0 14 * * 6,0" };

export default async (req) => runExecutor(req);
