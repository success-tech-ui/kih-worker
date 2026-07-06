// Session Time Gate
// Prevents scans during low-liquidity hours
// London: 6-9 AM CST ✅
// NY Overlap: 7-11 AM CST ✅  
// Skip: Everything else (especially 8:33 PM CST dead hours)

/**
 * Check if current time is within a liquid trading session
 * @returns {object} { isLiquid, sessionName, nextSession, minutesUntilNext }
 */
export function checkLiquidSession() {
  const now = new Date();
  const cstHour = parseInt(now.toLocaleString("en-US", { 
    timeZone: "America/Chicago", 
    hour: "2-digit", 
    hour12: false 
  }));
  
  const cstMin = parseInt(now.toLocaleString("en-US", { 
    timeZone: "America/Chicago", 
    minute: "2-digit" 
  }));

  const totalMinutes = cstHour * 60 + cstMin;

  // London Session: 6 AM - 9 AM CST (360-540 min)
  const londonStart = 6 * 60;    // 360
  const londonEnd = 9 * 60;      // 540

  // NY Overlap: 7 AM - 11 AM CST (420-660 min)
  const nyStart = 7 * 60;        // 420
  const nyEnd = 11 * 60;         // 660

  let isLiquid = false;
  let sessionName = null;
  let nextSession = null;
  let minutesUntilNext = null;

  if (totalMinutes >= londonStart && totalMinutes < londonEnd) {
    isLiquid = true;
    sessionName = "London";
  } else if (totalMinutes >= nyStart && totalMinutes < nyEnd) {
    isLiquid = true;
    sessionName = "NY Overlap";
  }

  // Calculate next session
  if (!isLiquid) {
    const tomorrow = new Date(now);
    tomorrow.setDate(tomorrow.getDate() + 1);

    if (totalMinutes < londonStart) {
      // London coming up today
      minutesUntilNext = londonStart - totalMinutes;
      nextSession = "London (today)";
    } else if (totalMinutes >= londonEnd && totalMinutes < nyStart) {
      // NY coming up today
      minutesUntilNext = nyStart - totalMinutes;
      nextSession = "NY Overlap (today)";
    } else if (totalMinutes >= nyEnd) {
      // Next London tomorrow
      minutesUntilNext = (24 * 60 - totalMinutes) + londonStart;
      nextSession = "London (tomorrow)";
    }
  }

  return {
    isLiquid,
    sessionName,
    nextSession,
    minutesUntilNext,
    currentCSTHour: cstHour,
    currentCSTMin: cstMin,
    isDead: !isLiquid
  };
}

/**
 * Determine if a scan should proceed based on session
 * Hard block: Outside liquid hours
 * Soft warn: Within 15 min of session end
 * @returns {object} { canScan, blockReason, warning, nextSession, minutesUntilNext }
 */
export function checkSessionGate() {
  const session = checkLiquidSession();

  if (!session.isLiquid) {
    return {
      canScan: false,
      blockReason: `Dead hours (${session.currentCSTHour.toString().padStart(2, "0")}:${session.currentCSTMin.toString().padStart(2, "0")} CST) — low liquidity`,
      warning: null,
      nextSession: session.nextSession,
      minutesUntilNext: session.minutesUntilNext
    };
  }

  // Check if we're within last 15 min of session (warn, don't block)
  let warning = null;
  if (session.sessionName === "London") {
    const londonEndMin = 9 * 60;
    const currentMin = session.currentCSTHour * 60 + session.currentCSTMin;
    if (londonEndMin - currentMin < 15) {
      warning = `⚠️ London session ending in ${londonEndMin - currentMin} min — consider NY session instead`;
    }
  } else if (session.sessionName === "NY Overlap") {
    const nyEndMin = 11 * 60;
    const currentMin = session.currentCSTHour * 60 + session.currentCSTMin;
    if (nyEndMin - currentMin < 15) {
      warning = `⚠️ NY session ending in ${nyEndMin - currentMin} min`;
    }
  }

  return {
    canScan: true,
    blockReason: null,
    warning,
    currentSession: session.sessionName,
    nextSession: null,
    minutesUntilNext: null
  };
}

/**
 * Format session gate for display
 */
export function formatSessionGate(gateResult) {
  if (gateResult.canScan) {
    let msg = `✅ ${gateResult.currentSession} session — good liquidity`;
    if (gateResult.warning) msg += `\n${gateResult.warning}`;
    return msg;
  } else {
    return `🔴 ${gateResult.blockReason}\n⏰ Next: ${gateResult.nextSession} (${gateResult.minutesUntilNext} min)`;
  }
}

/**
 * For scheduled scans: should this cron run?
 * Used by scan-london.mjs, scan-ny.mjs, etc.
 */
export function shouldRunScheduledScan(expectedSession) {
  const session = checkLiquidSession();

  if (expectedSession === "london" && session.sessionName === "London") return true;
  if (expectedSession === "ny" && session.sessionName === "NY Overlap") return true;
  if (expectedSession === "london-ny" && (session.sessionName === "London" || session.sessionName === "NY Overlap")) return true;

  return false;
}
