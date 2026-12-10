/* ==========================================================================
   H&M AI Assistant — automatic lead capture (Netlify Function)

   Takes the chat transcript, uses Gemini to pull out the customer's details,
   and emails the enquiry to the team. The customer never has to tap anything.

   Env vars (each channel is skipped if its key is absent, so you can switch
   extra channels on later without touching this file):
     GEMINI_API_KEY   - used for extraction (optional; regex fallback if absent)
     WEB3FORMS_KEY    - primary email delivery (free, no domain verification)
     RESEND_API_KEY   - alternative email delivery
     LEAD_EMAIL_TO    - recipient for Resend (default info@hmlocksmithandsecurity.co.uk)
     LEAD_EMAIL_FROM  - sender for Resend (must be a verified domain)
     WHATSAPP_TOKEN / WHATSAPP_PHONE_ID / WHATSAPP_TO - optional, future use
   ========================================================================== */

let lastExtractError = "";
const EXTRACT_MODELS = ["gemini-3.8-flash", "gemini-3.7-flash", "gemini-3.5-flash",
  "gemini-flash-latest", "gemini-3.5-flash-lite", "gemini-flash-lite-latest"];

const ALLOWED_HOSTS = [
  "thehmgroup.co.uk",
  "www.thehmgroup.co.uk",
  "hmlocksmithandsecurity.co.uk",
  "www.hmlocksmithandsecurity.co.uk",
  "localhost"
];

const DEFAULT_TO = "info@hmlocksmithandsecurity.co.uk";

/* Our own numbers. Harry quotes these in almost every reply, so they must
   never be mistaken for the customer's number. Compared digits-only. */
const OWN_NUMBERS = ["02031051145", "02033024022", "447956128990", "07956128990", "08001119999"];
function isOwnNumber(v) {
  const digits = String(v || "").replace(/\D/g, "");
  return OWN_NUMBERS.some((n) => digits === n || digits.endsWith(n.slice(-10)));
}
const MAX_BODY = 60000;

/* Netlify env var names are case-sensitive, and it is very easy to save
   "Gemini_API_key" when the code wants GEMINI_API_KEY. Look for the exact
   name first, then fall back to a case-insensitive match so a harmless
   spelling difference cannot silently disable the assistant. */
function pickEnv(exact, pattern) {
  if (process.env[exact]) return process.env[exact];
  const keys = Object.keys(process.env || {});
  for (const k of keys) {
    if (pattern.test(k) && process.env[k]) return process.env[k];
  }
  return "";
}
const geminiKey = () => pickEnv("GEMINI_API_KEY", /^(google[_-]?)?gemini[_-]?api[_-]?key$/i);
const web3formsKey = () => pickEnv("WEB3FORMS_KEY", /^web3[_-]?forms?[_-]?(key|access[_-]?token|token)$/i);
const resendKey = () => pickEnv("RESEND_API_KEY", /^resend[_-]?api[_-]?key$/i);

exports.handler = async (event) => {
  // Health check: configuration only, never calls the model.
  if (event.httpMethod === "GET") {
    return json(200, {
      ok: true,
      extraction: !!geminiKey(),
      netlifyForms: true,
      web3forms: !!web3formsKey(),
      resend: !!resendKey(),
      whatsapp: !!(process.env.WHATSAPP_TOKEN && process.env.WHATSAPP_PHONE_ID)
    });
  }
  if (event.httpMethod !== "POST") return json(405, { error: "Method not allowed" });
  if (!originAllowed(event)) return json(403, { error: "Forbidden" });

  const payload = parseBody(event);
  if (!payload) return json(400, { error: "Bad request" });

  const transcript = Array.isArray(payload.transcript) ? payload.transcript.slice(-40) : [];
  const convo = transcript
    .filter((m) => m && m.text)
    .map((m) => (m.role === "user" ? "Customer: " : "Harry: ") + String(m.text).slice(0, 1200))
    .join("\n");

  if (!convo.trim()) return json(400, { error: "Empty transcript" });

  // 1) Extract structured details (AI first, regex as a safety net)
  // Only the customer's own turns, so Harry quoting our phone number cannot
  // be scraped back as the customer's contact details.
  const customerSaid = transcript
    .filter((m) => m && m.role === "user" && m.text)
    .map((m) => String(m.text).slice(0, 1200))
    .join("\n");

  let details = await extractWithAI(convo).catch(() => null);
  if (!details) details = {};
  if (isOwnNumber(details.phone)) details.phone = "";
  const fallback = regexScan(customerSaid);
  ["name", "phone", "service", "area", "urgency", "summary"].forEach((k) => {
    if (!details[k] && fallback[k]) details[k] = fallback[k];
  });
  if (payload.hints && typeof payload.hints === "object") {
    Object.keys(payload.hints).forEach((k) => {
      if (!details[k] && payload.hints[k]) details[k] = String(payload.hints[k]).slice(0, 200);
    });
  }

  // A lead with no way to contact the customer is not worth emailing.
  if (!details.phone && !details.email) return json(200, { ok: true, skipped: "no contact details" });

  const subject = "New website chat enquiry" +
    (details.name ? " - " + details.name : "") +
    (details.urgency && /emerg|urgent|now/i.test(details.urgency) ? " (URGENT)" : "");

  const report = buildReport(details, convo, payload);

  // 2) Deliver. Every channel is optional and skipped when unconfigured.
  const results = {};

  // Primary channel: Netlify Forms. Same platform as the site, so there is no
  // third-party API to rate limit or bot-block us. Requires form detection to
  // be enabled on the site (Site configuration > Forms).
  results.netlifyForms = await sendNetlifyForm(details, convo, payload).catch((e) => "error: " + msg(e));

  // Backups are only attempted if the primary channel failed, so a working
  // delivery is not reported alongside a pointless error from a dormant one.
  if (results.netlifyForms !== "sent") {
    if (web3formsKey()) {
      results.web3forms = await sendWeb3Forms(subject, report, details).catch((e) => "error: " + msg(e));
    }
    if (resendKey()) {
      results.resend = await sendResend(subject, report).catch((e) => "error: " + msg(e));
    }
  }
  if (process.env.WHATSAPP_TOKEN && process.env.WHATSAPP_PHONE_ID && process.env.WHATSAPP_TO) {
    results.whatsapp = await sendWhatsApp(report).catch((e) => "error: " + msg(e));
  }

  const debug = /(?:^|[?&])debug=1/.test(event.rawQuery || event.rawUrl || "");
  const delivered = Object.values(results).some((r) => r === "sent");
  const diag = debug ? { extractError: lastExtractError || null, extracted: Object.keys(details) } : undefined;
  if (!Object.keys(results).length) {
    return json(200, { ok: false, error: "No delivery channel configured", details: redact(details) });
  }
  return json(delivered ? 200 : 502, { ok: delivered, results, details: redact(details), _debug: diag });
};

/* ----------------------------------------------------------- extraction */
async function extractWithAI(convo) {
  const key = geminiKey();
  if (!key) return null;

  const instruction =
    "Extract the customer's enquiry details from this chat transcript for a London " +
    "locksmith and building company. Return ONLY JSON matching the schema. Use an " +
    "empty string for anything not stated - never guess or invent. 'summary' is one " +
    "short sentence describing what the customer needs. IMPORTANT: 'phone' must be " +
    "the CUSTOMER's own number. The assistant quotes the company's numbers " +
    "(0203 105 1145, 0203 302 4022) in its replies - never return those as the " +
    "customer's phone. If the customer has not given a number, return an empty string.";

  const schema = {
    type: "OBJECT",
    properties: {
      name: { type: "STRING" },
      phone: { type: "STRING" },
      email: { type: "STRING" },
      service: { type: "STRING" },
      area: { type: "STRING" },
      urgency: { type: "STRING" },
      summary: { type: "STRING" }
    },
    required: ["name", "phone", "service", "area", "urgency", "summary"]
  };

  const why = [];
  for (const model of EXTRACT_MODELS) {
    try {
      const url = "https://generativelanguage.googleapis.com/v1beta/models/" +
        encodeURIComponent(model) + ":generateContent?key=" + encodeURIComponent(key);
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 15000);
      let res;
      try {
        res = await fetch(url, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          signal: controller.signal,
          body: JSON.stringify({
            systemInstruction: { parts: [{ text: instruction }] },
            contents: [{ role: "user", parts: [{ text: convo.slice(0, 12000) }] }],
            generationConfig: {
              temperature: 0,
              maxOutputTokens: 800,
              responseMimeType: "application/json",
              responseSchema: schema,
              thinkingConfig: { thinkingBudget: 0 }
            }
          })
        });
      } finally { clearTimeout(timer); }
      if (!res.ok) { why.push(model + ": HTTP " + res.status + " " + (await res.text().catch(() => "")).slice(0, 110)); continue; }
      const data = await res.json();
      const parts = data && data.candidates && data.candidates[0] &&
        data.candidates[0].content && data.candidates[0].content.parts;
      if (!Array.isArray(parts)) { why.push(model + ": no parts (" + ((data.candidates && data.candidates[0] && data.candidates[0].finishReason) || "none") + ")"); continue; }
      const text = parts.filter((p) => p && typeof p.text === "string" && p.thought !== true)
        .map((p) => p.text).join("").trim();
      if (!text) { why.push(model + ": empty text"); continue; }
      const obj = JSON.parse(text);
      if (obj && typeof obj === "object") {
        Object.keys(obj).forEach((k) => { obj[k] = String(obj[k] || "").slice(0, 300); });
        return obj;
      }
    } catch (e) { why.push(model + ": " + msg(e)); }
  }
  lastExtractError = why.join(" | ");
  return null;
}

/* Safety net if the model is unavailable or returns nothing usable. */
function regexScan(convo) {
  const out = {};
  const all = convo.match(/(?:\+44\s?7\d{3}|\(?07\d{3}\)?|\+?44\s?\d{2,4}|\(?0\d{2,4}\)?)[\s.-]?\d{3,4}[\s.-]?\d{3,4}/g) || [];
  const usable = all.map((p) => p.trim())
    .filter((p) => !isOwnNumber(p))
    .filter((p) => p.replace(/\D/g, "").length >= 10);
  // A mobile is far more likely to be the customer's own number than a landline.
  const mobile = usable.filter((p) => /^(\+?44\s?7|0?7)/.test(p.replace(/[\s().-]/g, "")));
  const pick = (mobile.length ? mobile : usable).pop();
  if (pick) out.phone = pick;
  const email = convo.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/);
  if (email) out.email = email[0];
  const pc = convo.match(/\b([A-Z]{1,2}\d{1,2}[A-Z]?)\s?\d[A-Z]{2}\b/i);
  if (pc) out.area = pc[0].toUpperCase();
  if (/lock(ed)?\s?out|can'?t get in/i.test(convo)) out.service = "Emergency lockout";
  if (/emergency|urgent|right now|asap/i.test(convo)) out.urgency = "Urgent";
  return out;
}

/* -------------------------------------------------------------- report */
function buildReport(d, convo, payload) {
  const rows = [
    ["Name", d.name], ["Phone", d.phone], ["Email", d.email],
    ["Service", d.service], ["Area / postcode", d.area], ["Urgency", d.urgency]
  ].filter((r) => r[1]);

  const lines = [
    "NEW CHAT ENQUIRY - The H&M Group",
    "=================================",
    ""
  ];
  rows.forEach(([k, v]) => lines.push(k + ": " + v));
  if (d.summary) lines.push("", "Summary: " + d.summary);
  lines.push(
    "",
    "Page: " + (payload.page || "unknown"),
    "Time: " + new Date().toISOString(),
    "",
    "--------- FULL CONVERSATION ---------",
    convo
  );
  return lines.join("\n");
}

function redact(d) {
  const out = {};
  Object.keys(d).forEach((k) => {
    out[k] = k === "phone" && d[k] ? String(d[k]).replace(/\d(?=\d{3})/g, "*") : d[k];
  });
  return out;
}

/* ------------------------------------------------------------ delivery */
async function sendNetlifyForm(d, convo, payload) {
  const site = process.env.URL || "https://thehmgroup.co.uk";
  const extra = [
    d.summary ? "Summary: " + d.summary : "",
    d.email ? "Email: " + d.email : "",
    payload.page ? "Page: " + payload.page : ""
  ].filter(Boolean).join("\n");

  const body = new URLSearchParams();
  body.append("form-name", "chatbot-lead");
  body.append("name", d.name || "");
  body.append("phone", d.phone || "");
  body.append("service", d.service || "");
  body.append("area", d.area || "");
  body.append("urgency", d.urgency || "");
  body.append("details", extra);
  body.append("transcript", convo.slice(0, 8000));
  body.append("bot-field", "");

  const res = await fetch(site + "/", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: body.toString()
  });
  if (!res.ok) throw new Error("HTTP " + res.status + " (is form detection enabled?)");
  return "sent";
}

/* Secondary. Web3Forms is built for browser submissions and its API sits
   behind Cloudflare, which challenges serverless IPs, so this often returns
   403 from a function. Netlify Forms is the channel that actually delivers. */
async function sendWeb3Forms(subject, report, details) {
  const res = await fetch("https://api.web3forms.com/submit", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      // Web3Forms is behind Cloudflare, which serves a bot challenge to
      // requests that arrive with no User-Agent (as serverless fetch does).
      "User-Agent": "HMGroupWebsite/1.0 (+https://thehmgroup.co.uk)"
    },
    body: JSON.stringify({
      access_key: web3formsKey(),
      subject,
      from_name: "H&M Website Chat",
      name: details.name || "Website visitor",
      email: details.email || DEFAULT_TO,
      message: report
    })
  });
  const raw = await res.text().catch(() => "");
  let j = {};
  try { j = JSON.parse(raw); } catch (e) { /* non-JSON error page */ }
  if (!res.ok || j.success === false) {
    throw new Error("HTTP " + res.status + " " + String(j.message || raw).slice(0, 160));
  }
  return "sent";
}

async function sendResend(subject, report) {
  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: "Bearer " + resendKey(),
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      from: process.env.LEAD_EMAIL_FROM || "H&M Website <onboarding@resend.dev>",
      to: [process.env.LEAD_EMAIL_TO || DEFAULT_TO],
      subject,
      text: report
    })
  });
  if (!res.ok) throw new Error("HTTP " + res.status);
  return "sent";
}

async function sendWhatsApp(report) {
  const res = await fetch(
    "https://graph.facebook.com/v21.0/" + process.env.WHATSAPP_PHONE_ID + "/messages", {
      method: "POST",
      headers: {
        Authorization: "Bearer " + process.env.WHATSAPP_TOKEN,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        messaging_product: "whatsapp",
        to: process.env.WHATSAPP_TO,
        type: "text",
        text: { body: report.slice(0, 4000) }
      })
    });
  if (!res.ok) throw new Error("HTTP " + res.status);
  return "sent";
}

/* --------------------------------------------------------------- utils */
function parseBody(event) {
  try {
    if (event.body && typeof event.body === "object") return event.body;
    let raw = event.body || "";
    if (event.isBase64Encoded && raw) raw = Buffer.from(raw, "base64").toString("utf8");
    if (!raw) return null;
    if (raw.length > MAX_BODY) return null;
    return JSON.parse(raw);
  } catch (e) { return null; }
}

function originAllowed(event) {
  const h = event.headers || {};
  const src = h.origin || h.Origin || h.referer || h.Referer || "";
  if (!src) return true;
  try {
    const host = new URL(src).hostname;
    return ALLOWED_HOSTS.some((a) => host === a || host.endsWith("." + a) || host.endsWith(".netlify.app"));
  } catch (e) { return false; }
}

function msg(e) { return String(e && e.message || e).slice(0, 120); }

function json(statusCode, obj) {
  return {
    statusCode,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
    body: JSON.stringify(obj)
  };
}
