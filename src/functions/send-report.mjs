// ============================================================
// KIH Send Report — lets the cloud routine deliver its report
// to your inbox via Resend (bypasses Gmail's draft-only connector).
//
// The routine POSTs { subject, body } here; this sends it.
// Accepts plain text or HTML in body.
//
// Optional: set SEND_REPORT_TOKEN env var and pass ?token=... to
// stop random POSTs from emailing you.
// ============================================================
import { sendEmail } from "./lib/_notify.mjs";

import { ENV } from "../shims/env.mjs";
function escapeHtml(s) {
  return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export default async (req) => {
  if (req.method !== "POST") {
    return new Response(JSON.stringify({ ok: false, error: "POST only" }), {
      status: 405, headers: { "Content-Type": "application/json" }
    });
  }

  // optional shared-secret check
  const need = ENV.SEND_REPORT_TOKEN;
  if (need) {
    const url = new URL(req.url);
    const got = url.searchParams.get("token") || req.headers.get("x-report-token");
    if (got !== need) {
      return new Response(JSON.stringify({ ok: false, error: "unauthorized" }), {
        status: 401, headers: { "Content-Type": "application/json" }
      });
    }
  }

  try {
    const data = await req.json();
    const subject = data.subject || "KIH Morning Deep Scan";
    let body = data.body || data.html || data.text || "";
    if (!body) {
      return new Response(JSON.stringify({ ok: false, error: "no body provided" }), {
        status: 400, headers: { "Content-Type": "application/json" }
      });
    }

    // If body looks like plain text (no tags), wrap it in a styled shell.
    const looksHtml = /<[a-z][\s\S]*>/i.test(body);
    const html = looksHtml ? body : `
      <div style="max-width:620px;margin:0 auto;font-family:Arial,sans-serif;background:#09090f;color:#f1f5f9;padding:24px;border-radius:12px">
        <div style="text-align:center;border-bottom:1px solid #2a2a42;padding-bottom:14px;margin-bottom:14px">
          <div style="color:#fbbf24;font-weight:700;letter-spacing:2px;font-size:12px">KINGDOM IMPACT HOLDINGS</div>
          <div style="font-size:20px;font-weight:800;margin-top:4px">${escapeHtml(subject)}</div>
        </div>
        <pre style="white-space:pre-wrap;font-family:monospace;font-size:13px;line-height:1.5;color:#f1f5f9;margin:0">${escapeHtml(body)}</pre>
        <p style="color:#566070;font-size:11px;margin-top:16px;text-align:center">Delivered via KIH · Confirm on your chart before any trade.</p>
      </div>`;

    const sent = await sendEmail(subject, html);
    if (!sent) {
      return new Response(JSON.stringify({ ok: false, error: "email send failed — check RESEND_API_KEY / ALERT_EMAIL_TO" }), {
        status: 500, headers: { "Content-Type": "application/json" }
      });
    }
    return new Response(JSON.stringify({ ok: true, sent: true, subject }), {
      headers: { "Content-Type": "application/json" }
    });
  } catch (e) {
    return new Response(JSON.stringify({ ok: false, error: e.message }), {
      status: 500, headers: { "Content-Type": "application/json" }
    });
  }
};
