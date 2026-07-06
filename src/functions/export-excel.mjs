// ============================================================
// KIH Export Excel — on-demand trading progress spreadsheet.
// Visit this URL anytime to download a current .xlsx of your
// full journal: every fill, daily P&L, and a summary tab.
// GET /.netlify/functions/export-excel
// ============================================================
import * as XLSX from "xlsx";

import { getStore } from "../shims/blobs-kv-shim.mjs";
const STORE = "kih-trades";

async function blobStore() {
  return getStore(STORE);
}

export default async (req) => {
  try {
    const store = await blobStore();

    // Load journal + balance tracking.
    let journal = [];
    try { journal = (await store.get("journal", { type: "json" })) || []; } catch {}
    let balanceTrack = {};
    try { balanceTrack = (await store.get("balance-track", { type: "json" })) || {}; } catch {}

    // ---- Sheet 1: All fills ----
    const fillsRows = journal.map(r => ({
      Date: r.date || "",
      Time: r.time ? new Date(r.time).toLocaleString("en-US", { timeZone: "America/Chicago" }) : "",
      Account: r.account || "—",
      "Acct Type": r.accountType || (/LIVE/i.test(r.account || "") ? "live" : "demo"),
      Symbol: r.symbol || "",
      Direction: r.direction || "",
      Side: r.side || "",
      Qty: r.qty ?? "",
      "Fill Price": r.fillPrice ?? "",
      "Stop Loss": r.stopLoss ?? "",
      "Take Profit": r.takeProfit ?? "",
      Grade: r.grade || "—",
      Setup: r.setup || "",
      Source: r.source || ""
    }));
    if (!fillsRows.length) {
      fillsRows.push({ Date: "No trades logged yet", Time: "", Account: "", "Acct Type": "", Symbol: "", Direction: "", Side: "", Qty: "", "Fill Price": "", "Stop Loss": "", "Take Profit": "", Grade: "", Setup: "", Source: "" });
    }

    // ---- Sheet: By Account (demo vs live side by side) ----
    const byAcct = {};
    journal.forEach(r => {
      const a = r.account || "—";
      byAcct[a] = byAcct[a] || { account: a, type: r.accountType || (/LIVE/i.test(a) ? "live" : "demo"), fills: 0, system: 0, manual: 0 };
      byAcct[a].fills++;
      if (r.source === "system") byAcct[a].system++; else byAcct[a].manual++;
    });
    const acctRows = Object.values(byAcct).map(a => ({
      Account: a.account, Type: a.type, "Total Fills": a.fills, "System": a.system, "Manual": a.manual
    }));
    if (!acctRows.length) acctRows.push({ Account: "No data", Type: "", "Total Fills": 0, "System": 0, "Manual": 0 });

    // ---- Sheet 2: Daily summary (group fills by date) ----
    const byDay = {};
    journal.forEach(r => {
      const d = r.date || "unknown";
      byDay[d] = byDay[d] || { date: d, fills: 0, system: 0, manual: 0, grades: {} };
      byDay[d].fills++;
      if (r.source === "system") byDay[d].system++; else byDay[d].manual++;
      if (r.grade && r.grade !== "—") byDay[d].grades[r.grade] = (byDay[d].grades[r.grade] || 0) + 1;
    });
    const dailyRows = Object.values(byDay).sort((a, b) => a.date.localeCompare(b.date)).map(d => ({
      Date: d.date,
      "Total Fills": d.fills,
      "System Trades": d.system,
      "Manual Trades": d.manual,
      "Grades Traded": Object.entries(d.grades).map(([g, n]) => `${g}:${n}`).join(", ") || "—"
    }));
    if (!dailyRows.length) dailyRows.push({ Date: "No data", "Total Fills": 0, "System Trades": 0, "Manual Trades": 0, "Grades Traded": "—" });

    // ---- Sheet 3: Summary ----
    const totalFills = journal.length;
    const systemFills = journal.filter(r => r.source === "system").length;
    const manualFills = journal.filter(r => r.source === "manual").length;
    const gradeCounts = {};
    journal.forEach(r => { if (r.grade && r.grade !== "—") gradeCounts[r.grade] = (gradeCounts[r.grade] || 0) + 1; });
    const summaryRows = [
      { Metric: "Current Balance", Value: balanceTrack.lastBalance != null ? `$${balanceTrack.lastBalance}` : "—" },
      { Metric: "Last Updated", Value: balanceTrack.lastDate || "—" },
      { Metric: "Total Fills Logged", Value: totalFills },
      { Metric: "System Trades", Value: systemFills },
      { Metric: "Manual Trades", Value: manualFills },
      { Metric: "", Value: "" },
      { Metric: "— Fills by Grade —", Value: "" },
      ...Object.entries(gradeCounts).sort().map(([g, n]) => ({ Metric: `Grade ${g}`, Value: n })),
      { Metric: "", Value: "" },
      { Metric: "Note", Value: "P&L tracked via account balance change (broker-accurate). Fills are individual orders, not round-trip trades." }
    ];

    // ---- Build workbook ----
    const wb = XLSX.utils.book_new();
    const wsSummary = XLSX.utils.json_to_sheet(summaryRows);
    const wsAccounts = XLSX.utils.json_to_sheet(acctRows);
    const wsDaily = XLSX.utils.json_to_sheet(dailyRows);
    const wsFills = XLSX.utils.json_to_sheet(fillsRows);
    wsSummary["!cols"] = [{ wch: 26 }, { wch: 60 }];
    wsAccounts["!cols"] = [{ wch: 20 }, { wch: 8 }, { wch: 12 }, { wch: 10 }, { wch: 10 }];
    wsDaily["!cols"] = [{ wch: 12 }, { wch: 12 }, { wch: 14 }, { wch: 14 }, { wch: 24 }];
    wsFills["!cols"] = [{ wch: 12 }, { wch: 22 }, { wch: 18 }, { wch: 10 }, { wch: 12 }, { wch: 10 }, { wch: 8 }, { wch: 8 }, { wch: 12 }, { wch: 12 }, { wch: 12 }, { wch: 8 }, { wch: 14 }, { wch: 10 }];
    XLSX.utils.book_append_sheet(wb, wsSummary, "Summary");
    XLSX.utils.book_append_sheet(wb, wsAccounts, "By Account");
    XLSX.utils.book_append_sheet(wb, wsDaily, "Daily");
    XLSX.utils.book_append_sheet(wb, wsFills, "All Fills");

    const buf = XLSX.write(wb, { type: "buffer", bookType: "xlsx" });
    const today = new Date().toISOString().slice(0, 10);

    return new Response(buf, {
      status: 200,
      headers: {
        "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "Content-Disposition": `attachment; filename="KIH-Trading-Progress-${today}.xlsx"`
      }
    });
  } catch (e) {
    return new Response(JSON.stringify({ ok: false, error: e.message }), {
      status: 500, headers: { "Content-Type": "application/json" }
    });
  }
};
