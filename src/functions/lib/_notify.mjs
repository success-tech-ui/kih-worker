import { ENV } from "../../shims/env.mjs";

// ============================================================
// KIH Notifications — email / SMS / WhatsApp
// Used for confirm-to-place prompts AND fill confirmations.
//
// Email: Resend or Brevo — switch via EMAIL_PROVIDER env var.
//   EMAIL_PROVIDER=resend  -> Resend primary, Brevo fallback (if configured)
//   EMAIL_PROVIDER=brevo   -> Brevo primary, Resend fallback (if configured)
//   (unset)                -> defaults to Resend, same fallback behavior
// SMS + WhatsApp: Twilio (SMS ready; WhatsApp needs Business API approval)
//
// Env vars:
//   EMAIL_PROVIDER (resend | brevo — optional, defaults to resend)
//   RESEND_API_KEY, ALERT_EMAIL_TO, ALERT_EMAIL_FROM
//   BREVO_API_KEY   (uses the same ALERT_EMAIL_TO / ALERT_EMAIL_FROM)
//   TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN
//   TWILIO_SMS_FROM, TWILIO_WHATSAPP_FROM   (Twilio numbers)
//   ALERT_PHONE_TO          (your number, e.g. +15551234567)
//   ALERT_WHATSAPP_TO       (your WhatsApp, e.g. whatsapp:+15551234567)
// ============================================================

// ---- EMAIL: Resend ----
async function sendViaResend(subject, html, to, from) {
  const key = ENV.RESEND_API_KEY;
  if (!key) { console.log("resend: missing RESEND_API_KEY"); return false; }
  const r = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: JSON.stringify({ from, to: [to], subject, html })
  });
  if (!r.ok) { console.log("resend error", r.status, await r.text()); return false; }
  console.log("email sent via Resend");
  return true;
}

// ---- EMAIL: Brevo ----
async function sendViaBrevo(subject, html, to, from) {
  const key = ENV.BREVO_API_KEY;
  if (!key) { console.log("brevo: missing BREVO_API_KEY"); return false; }
  const r = await fetch("https://api.brevo.com/v3/smtp/email", {
    method: "POST",
    headers: { "api-key": key, "Content-Type": "application/json" },
    body: JSON.stringify({
      sender: { email: from },
      to: [{ email: to }],
      subject,
      htmlContent: html
    })
  });
  if (!r.ok) { console.log("brevo error", r.status, await r.text()); return false; }
  console.log("email sent via Brevo");
  return true;
}

// ---- EMAIL (provider switch + automatic fallback) ----
export async function sendEmail(subject, html) {
  const to = ENV.ALERT_EMAIL_TO;
  const from = ENV.ALERT_EMAIL_FROM || "onboarding@resend.dev";
  if (!to) { console.log("email: missing ALERT_EMAIL_TO"); return false; }

  const primary = (ENV.EMAIL_PROVIDER || "resend").toLowerCase();
  const providers = primary === "brevo"
    ? [sendViaBrevo, sendViaResend]
    : [sendViaResend, sendViaBrevo];

  for (const send of providers) {
    if (await send(subject, html, to, from)) return true;
  }
  console.log("email: both providers failed or unconfigured");
  return false;
}

// ---- TWILIO (SMS + WhatsApp share one API) ----
async function twilioSend(from, to, body) {
  const sid = ENV.TWILIO_ACCOUNT_SID, tok = ENV.TWILIO_AUTH_TOKEN;
  if (!sid || !tok) { console.log("twilio: missing env"); return false; }
  const params = new URLSearchParams({ From: from, To: to, Body: body });
  const r = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`, {
    method: "POST",
    headers: {
      Authorization: "Basic " + Buffer.from(`${sid}:${tok}`).toString("base64"),
      "Content-Type": "application/x-www-form-urlencoded"
    },
    body: params
  });
  if (!r.ok) { console.log("twilio error", r.status, await r.text()); return false; }
  return true;
}

export async function sendSMS(body) {
  const from = ENV.TWILIO_SMS_FROM, to = ENV.ALERT_PHONE_TO;
  if (!from || !to) { console.log("sms: missing env"); return false; }
  return twilioSend(from, to, body);
}

export async function sendWhatsApp(body) {
  const from = ENV.TWILIO_WHATSAPP_FROM, to = ENV.ALERT_WHATSAPP_TO;
  if (!from || !to) { console.log("whatsapp: missing env"); return false; }
  // Twilio WhatsApp numbers must be prefixed "whatsapp:"
  const f = from.startsWith("whatsapp:") ? from : `whatsapp:${from}`;
  const t = to.startsWith("whatsapp:") ? to : `whatsapp:${to}`;
  return twilioSend(f, t, body);
}

// ---- Formatters ----
export function fmtTicketText(s) {
  return `KIH ${s.grade} ${s.direction} ${s.symbol}\n` +
    `Entry ${s.entry} | SL ${s.stopLoss} | TP1 ${s.takeProfit}\n` +
    `Size ${s.size} | Risk ${s.riskPct}%`;
}

export function fmtConfirmText(s, confirmUrl) {
  return `${fmtTicketText(s)}\n\nReply YES to place, or tap:\n${confirmUrl}`;
}

export function fmtFilterFlaggedEmail(s, liveVerdict) {
  const d = liveVerdict.dashboard || [];
  const rows = d.map(f => `
      <tr><td style="color:#b0bdcc;padding:4px 0">${f.name}</td>
          <td style="text-align:right;color:${f.passed ? '#34d399' : '#f87171'}">${f.passed ? 'pass' : 'fail'} — ${f.actual}</td></tr>`).join("");

  return `<div style="font-family:Arial;max-width:560px;margin:0 auto;background:#09090f;color:#f1f5f9;padding:24px;border-radius:12px">
    <div style="color:#fbbf24;font-weight:700;letter-spacing:2px;font-size:12px">KINGDOM IMPACT HOLDINGS</div>
    <h2 style="color:#34d399;margin:6px 0 14px">✓ ORDER PLACED — committee grade accepted</h2>
    <table style="width:100%;font-family:monospace;font-size:14px;border-collapse:collapse">
      <tr><td style="color:#b0bdcc;padding:4px 0">Symbol</td><td style="text-align:right;font-weight:700">${s.symbol} ${s.direction}</td></tr>
      <tr><td style="color:#b0bdcc;padding:4px 0">Grade (committee)</td><td style="text-align:right;color:#34d399">${s.grade} — this is what placed the trade</td></tr>
      <tr><td style="color:#b0bdcc;padding:4px 0">Live Score</td><td style="text-align:right;font-weight:700;color:#fbbf24">${liveVerdict.liveScore ?? "—"}</td></tr>
      <tr><td style="color:#b0bdcc;padding:4px 0">Live Bias</td><td style="text-align:right">${liveVerdict.liveBias ?? "—"} (drafted: ${s.direction}, match: ${liveVerdict.biasMatch ? "yes" : "no"})</td></tr>
    </table>
    
    <table style="width:100%;font-family:monospace;font-size:12px;border-collapse:collapse;margin-top:6px">${rows}</table>
    <p style="color:#7c8fa3;font-size:12px;margin-top:14px">Live filter check ran for visibility — the committee grade is the final word. Check the fill confirmation email for the actual placed price/SL/TP.</p>
  </div>`;
}

export function fmtFilterRejectEmail(s, liveVerdict) {
  const d = liveVerdict.dashboard || [];
  const rows = d.map(f => `
      <tr><td style="color:#b0bdcc;padding:4px 0">${f.name}</td>
          <td style="text-align:right;color:${f.passed ? '#34d399' : '#f87171'}">${f.passed ? 'pass' : 'fail'} — ${f.actual}</td></tr>`).join("");

  return `<div style="font-family:Arial;max-width:560px;margin:0 auto;background:#09090f;color:#f1f5f9;padding:24px;border-radius:12px">
    <div style="color:#fbbf24;font-weight:700;letter-spacing:2px;font-size:12px">KINGDOM IMPACT HOLDINGS</div>
    <h2 style="color:#f87171;margin:6px 0 14px">🚫 FILTER REJECTED — informational, nothing placed</h2>
    <table style="width:100%;font-family:monospace;font-size:14px;border-collapse:collapse">
      <tr><td style="color:#b0bdcc;padding:4px 0">Symbol</td><td style="text-align:right;font-weight:700">${s.symbol} ${s.direction}</td></tr>
      <tr><td style="color:#b0bdcc;padding:4px 0">Grade (committee)</td><td style="text-align:right">${s.grade}</td></tr>
      <tr><td style="color:#b0bdcc;padding:4px 0">Live Score</td><td style="text-align:right;font-weight:700;color:#fbbf24">${liveVerdict.liveScore ?? "—"}</td></tr>
      <tr><td style="color:#b0bdcc;padding:4px 0">Live Bias</td><td style="text-align:right">${liveVerdict.liveBias ?? "—"} (drafted: ${s.direction}, match: ${liveVerdict.biasMatch ? "yes" : "no"})</td></tr>
      <tr><td style="color:#b0bdcc;padding:4px 0;border-top:1px solid #2a2a42;padding-top:8px">Entry</td><td style="text-align:right;border-top:1px solid #2a2a42;padding-top:8px">${s.entry}</td></tr>
      <tr><td style="color:#b0bdcc;padding:4px 0">Stop Loss</td><td style="text-align:right;color:#f87171">${s.stopLoss}</td></tr>
      <tr><td style="color:#b0bdcc;padding:4px 0">Take Profit</td><td style="text-align:right;color:#34d399">${s.takeProfit}</td></tr>
    </table>
    <p style="color:#f1f5f9;font-size:13px;margin-top:14px">${liveVerdict.summary ?? ""}</p>
    <table style="width:100%;font-family:monospace;font-size:12px;border-collapse:collapse;margin-top:6px">${rows}</table>
    <p style="color:#7c8fa3;font-size:12px;margin-top:14px">No order was placed on any account. This is purely so you have the full picture — review and place manually in TradeLocker if you still want it.</p>
  </div>`;
}

export function fmtFillEmail(result, s) {
  const f = result.fill || {};
  // sizePlaced = what the broker actually accepted (auto-computed from balance + risk%)
  // s.size is undefined when auto-sized, so always prefer result.sizePlaced
  const sizePlaced  = result.sizePlaced ?? s.size ?? "—";
  const riskPctUsed = result.riskPctUsed ?? s.riskPct ?? "—";
  const balance     = result.balance ?? result.advisory?.currentBalance;
  const balStr      = balance != null ? `$${Number(balance).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : "—";
  // True risk when small-account recalculation was applied (minLot used instead of computed lot)
  const trueRiskPct    = s._trueRiskPct ?? result._trueRiskPct ?? null;
  const trueRiskDollar = s._trueRiskDollar ?? result._trueRiskDollar ?? null;
  const riskDisplay    = trueRiskPct != null
    ? `${trueRiskPct}% ($${trueRiskDollar}) ⚠️ min lot`
    : `${riskPctUsed}%`;

  const gc = { "A+": "#10b981", "A": "#34d399", "B+": "#fbbf24", "B": "#f87171", "C": "#94a3b8" };
  const gcBg = { "A+": "#064e3b", "A": "#065f46", "B+": "#78350f", "B": "#7f1d1d", "C": "#1e293b" };
  const gcText = { "A+": "#6ee7b7", "A": "#34d399", "B+": "#fbbf24", "B": "#f87171", "C": "#94a3b8" };
  const gradeColor = gc[s.grade] || "#94a3b8";
  const dirBg = s.direction === "Long" ? "#1e3a5f" : "#4a1942";
  const dirText = s.direction === "Long" ? "#93c5fd" : "#f0abfc";
  const acctType = result.accountType?.toUpperCase() || "DEMO";
  const now = new Date().toLocaleString("en-US", { timeZone: "America/Chicago" });
  const minLotWarn = trueRiskPct != null ? `<div style="background:#78350f;border:1px solid #f59e0b;border-radius:6px;padding:8px 12px;margin-bottom:12px;font-size:12px;color:#fde68a">⚠️ Min-lot sizing applied — true risk is ${trueRiskPct}% ($${trueRiskDollar}), not the requested ${riskPctUsed}%. Fund the account to enable proportional sizing.</div>` : "";
  // Broker refused to accept SL/TP attached to the entry order due to trade
  // session status — order was placed entry-only and the stop was (or was
  // attempted to be) attached in a follow-up call. Always show this: even
  // on success it's worth knowing the stop briefly didn't exist; on failure
  // it's the loudest thing in the email, since the position is unprotected.
  const slFallbackWarn = result.enteredWithoutSL
    ? (result.slAttachedAfterFallback?.ok
        ? `<div style="background:#1a1505;border:1px solid #92400e55;border-radius:6px;padding:8px 12px;margin-bottom:12px;font-size:12px;color:#fde68a">ℹ️ Broker forbade SL/TP at entry (trade session status) — order placed entry-only, then stop-loss/take-profit attached in a follow-up call. Confirm the stop is live on the broker platform.</div>`
        : `<div style="background:#450a0a;border:2px solid #dc2626;border-radius:6px;padding:10px 12px;margin-bottom:12px;font-size:13px;color:#fecaca;font-weight:700">🚨 POSITION IS UNPROTECTED — ${result.warning || "broker forbade SL/TP at entry and the follow-up stop-loss attach also failed"}. Attach a stop manually on the broker platform now.</div>`)
    : "";
  const advisoryWarnings = (result.advisory?.warnings || []).map(w => `<div style="background:#1a1505;border:1px solid #92400e55;border-radius:6px;padding:6px 10px;margin-bottom:6px;font-size:12px;color:#fde68a">${w}</div>`).join("");

  return `<div style="max-width:620px;margin:0 auto;font-family:Arial,sans-serif;background:#09090f;color:#f1f5f9;padding:28px;border-radius:14px">

    <!-- Header -->
    <div style="text-align:center;border-bottom:1px solid #2a2a42;padding-bottom:16px;margin-bottom:18px">
      <div style="font-size:11px;letter-spacing:3px;color:#fbbf24;font-weight:700;text-transform:uppercase">Kingdom Impact Holdings</div>
      <div style="font-size:22px;font-weight:800;margin-top:6px;color:#34d399">✓ Order Placed — ${acctType}</div>
      <div style="font-size:12px;color:#566070;margin-top:4px">${now} CST &nbsp;·&nbsp; GatesFX / TradeLocker</div>
    </div>

    ${minLotWarn}${slFallbackWarn}${advisoryWarnings}

    <!-- Asset header -->
    <div style="display:flex;justify-content:space-between;align-items:flex-start;margin-bottom:14px">
      <div>
        <div style="font-size:18px;font-weight:800;color:#f1f5f9">${s.symbol}</div>
        <div style="font-size:12px;color:#566070;margin-top:2px">${s.cls || ""}</div>
      </div>
      <div style="display:flex;flex-direction:column;align-items:flex-end;gap:5px">
        <span style="background:${gcBg[s.grade] || "#1e293b"};color:${gcText[s.grade] || "#94a3b8"};border:1px solid ${gradeColor}40;border-radius:20px;padding:4px 14px;font-size:13px;font-weight:800">${s.grade} Grade</span>
        <span style="background:${dirBg};color:${dirText};border-radius:20px;font-size:11px;padding:2px 10px;font-weight:700">${s.direction}</span>
      </div>
    </div>

    <!-- Fill price levels -->
    <div style="display:grid;grid-template-columns:1fr 1fr 1fr 1fr;gap:8px;margin-bottom:14px">
      <div style="background:#1a1a2e;border-radius:8px;padding:10px;text-align:center">
        <div style="font-size:10px;color:#566070;text-transform:uppercase;letter-spacing:.5px;margin-bottom:4px">Intended</div>
        <div style="font-size:12px;font-weight:700;color:#b0bdcc;font-family:monospace">${s.entry}</div>
      </div>
      <div style="background:#0d2010;border:1px solid #10b98140;border-radius:8px;padding:10px;text-align:center">
        <div style="font-size:10px;color:#566070;text-transform:uppercase;letter-spacing:.5px;margin-bottom:4px">Fill price</div>
        <div style="font-size:12px;font-weight:700;color:#10b981;font-family:monospace">${f.avgPrice ?? f.openPrice ?? "—"}</div>
      </div>
      <div style="background:#2a1010;border:1px solid #f8717140;border-radius:8px;padding:10px;text-align:center">
        <div style="font-size:10px;color:#566070;text-transform:uppercase;letter-spacing:.5px;margin-bottom:4px">Stop loss</div>
        <div style="font-size:12px;font-weight:700;color:#f87171;font-family:monospace">${f.stopLoss ?? s.stopLoss ?? "—"}</div>
      </div>
      <div style="background:#0d2a1a;border:1px solid #34d39940;border-radius:8px;padding:10px;text-align:center">
        <div style="font-size:10px;color:#566070;text-transform:uppercase;letter-spacing:.5px;margin-bottom:4px">Take profit</div>
        <div style="font-size:12px;font-weight:700;color:#34d399;font-family:monospace">${f.takeProfit ?? s.takeProfit ?? "—"}</div>
      </div>
    </div>

    <!-- Order details -->
    <div style="background:#0f0f1a;border:1px solid #2a2a42;border-radius:8px;padding:14px;font-family:monospace;font-size:13px">
      <div style="display:flex;justify-content:space-between;padding:5px 0;border-bottom:1px solid #2a2a42"><span style="color:#566070">Size placed</span><span style="color:#fbbf24;font-weight:700">${sizePlaced} lots</span></div>
      <div style="display:flex;justify-content:space-between;padding:5px 0;border-bottom:1px solid #2a2a42"><span style="color:#566070">Risk used</span><span style="color:${trueRiskPct != null ? "#fbbf24" : "#f1f5f9"};font-weight:${trueRiskPct != null ? "700" : "400"}">${riskDisplay}</span></div>
      <div style="display:flex;justify-content:space-between;padding:5px 0;border-bottom:1px solid #2a2a42"><span style="color:#566070">Account balance</span><span style="color:#f1f5f9">${balStr}</span></div>
      <div style="display:flex;justify-content:space-between;padding:5px 0;border-bottom:1px solid #2a2a42"><span style="color:#566070">Account type</span><span style="color:#f1f5f9">${acctType}</span></div>
      <div style="display:flex;justify-content:space-between;padding:5px 0"><span style="color:#566070">Order ID</span><span style="color:#566070;font-size:11px">${result.orderId ?? "—"}</span></div>
    </div>

    ${s.scanCard ? s.scanCard : ""}

    <div style="margin-top:14px;font-size:11px;color:#2a2a42;text-align:center">
      Fill confirmed by TradeLocker · Monitor and manage on GatesFX platform · Faith · Excellence · Impact
    </div>
  </div>`;
}
