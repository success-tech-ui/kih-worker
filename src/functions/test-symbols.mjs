import { ASSET_LOOKUP } from "./lib/_assets.mjs";

export default async (req) => {
  // Test what we receive
  const url = new URL(req.url);
  const querySymbols = url.searchParams.get("symbols") || "EUR/USD,XAU/USD";
  
  // Parse like deep-analysis does
  const symbolList = String(querySymbols).split(",").map(s => s.trim()).filter(Boolean);
  
  // Validate
  const validatedSymbols = symbolList.filter(s => {
    const valid = !!ASSET_LOOKUP[s];
    return valid;
  });

  return new Response(
    JSON.stringify({
      ok: true,
      received: querySymbols,
      parsed: symbolList,
      validated: validatedSymbols,
      lookupSize: Object.keys(ASSET_LOOKUP).length,
      sampleLookupKeys: Object.keys(ASSET_LOOKUP).slice(0, 5),
      testSymbols: {
        "EUR/USD": !!ASSET_LOOKUP["EUR/USD"],
        "XAU/USD": !!ASSET_LOOKUP["XAU/USD"],
        "BTC/USD": !!ASSET_LOOKUP["BTC/USD"],
      }
    }, null, 2),
    { 
      status: 200, 
      headers: { "Content-Type": "application/json" } 
    }
  );
};
