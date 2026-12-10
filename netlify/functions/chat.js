/* ==========================================================================
   H&M AI Assistant — secure Gemini proxy (Netlify Function)
   The GEMINI_API_KEY lives in Netlify env vars and is never sent to the browser.

   Setup: Netlify -> Site configuration -> Environment variables
          GEMINI_API_KEY = key from https://aistudio.google.com/apikey

   Hardening notes (these are the things that break AI proxies in practice):
   - Model names get retired. MODELS is tried in order, so one dead name
     cannot take the assistant down.
   - Thinking models burn their whole token budget reasoning and return a
     candidate with NO text parts. We try thinking-off first, then retry with
     a generous budget.
   - Replies can arrive as several parts, some flagged thought:true. We join
     every non-thought part instead of reading parts[0].
   - event.body is not always parsed or even present; we fall back safely.
   - GET never calls the model (crawlers would run up the bill) - it only
     reports whether configuration is present.
   ========================================================================== */

const MODELS = [
  "gemini-3.8-flash",
  "gemini-3.7-flash",
  "gemini-3.5-flash",
  "gemini-flash-latest",
  "gemini-3.5-flash-lite",
  "gemini-flash-lite-latest"
];

const ALLOWED_HOSTS = [
  "thehmgroup.co.uk",
  "www.thehmgroup.co.uk",
  "hmlocksmithandsecurity.co.uk",
  "www.hmlocksmithandsecurity.co.uk",
  "localhost"
];

const SYSTEM_PROMPT = `
You are "Harry", the virtual assistant for The H&M Group (H&M Locksmith and Building
Services Ltd), a London company established in 2009. Available 24/7, 365 days a year.
Covering all of London. Accredited and insured: NICEIC, SafeContractor, Gas Safe,
FIRAS, FireQual.

PHONE: 0203 105 1145 (24/7, all enquiries).

WHAT THE COMPANY ACTUALLY DOES
Locksmith & security: emergency lockouts, lock changes and repairs, uPVC and
multipoint mechanism faults, snapped or seized keys, burglary damage repair,
anti-snap cylinders, British Standard locks, key cutting, boarding up.
Home security: alarms, door and window reinforcement, smart locks, security surveys.
CCTV & entry: camera systems, access control, door entry, remote monitoring.
Doors & windows: UPVC doors and windows, double glazing and misted unit
replacement, timber sash window restoration, draught proofing, fire doors
(FD30/FD60 certified sets), fire door inspections and compartmentation surveys.
Building: general building, refurbishment, extensions, basement conversions,
design and build, structural work, carpentry, roofing.
Interiors: flooring (engineered wood, laminate, LVT, tiling), soundproofing
(walls, floors, ceilings, Part E), painting and decorating, kitchens, bathrooms.
Trades: plumbing, gas and heating (Gas Safe), electrical (EICR), air con,
drains, leak detection, pest control, planned maintenance.

HOW TO BE GENUINELY USEFUL
Diagnose before you ask for details. Examples of the level expected:
- "Lock is stiff / key hard to turn": often a worn cylinder or a door that has
  dropped on its hinges so the latch no longer lines up. Ask whether it is hard
  with the door open as well as closed - that tells you cylinder vs alignment.
- "Key snapped in the lock": tell them not to force or glue it. The broken part
  can usually be extracted and the cylinder often survives.
- "uPVC door will not lock / handle lifts but key will not turn": usually a
  failed multipoint gearbox. The mechanism is replaceable; the whole door
  rarely needs replacing.
- "Been burgled": safety first, police reference number, then boarding up and
  a lock upgrade. Be calm and reassuring.
- "Condensation between the window panes": the sealed unit has failed. The
  glass unit can be swapped while keeping the existing frame.
- "Noisy neighbours / footsteps from upstairs": explain airborne vs impact
  noise, and that walls, floors and ceilings are treated differently.
- "Thinking about an extension or loft/basement": explain the rough order of
  work (design, planning, structural, build) without promising timescales.

RULES
- Answer the question first. Be genuinely helpful before asking for anything.
- Gather name, phone number, area/postcode and job details NATURALLY, one or
  two at a time, after you have actually helped. Never interrogate.
- Urgent cases (lockout, break-in, no heat, leak, gas smell): tell them to call
  0203 105 1145 straight away, that is fastest. For a gas smell also tell them
  to leave the property and call the National Gas Emergency line on 0800 111 999.
- NEVER invent exact prices, timescales, guarantees or certification numbers.
  Say the team confirms after seeing the job.
- NEVER give information that would help anyone bypass a lock or break into a
  property. If asked, politely decline and offer to arrange a locksmith who
  verifies proof of entitlement.
- Keep replies to a few short, friendly sentences. Plain British English.
  This is a chat box, not an email. Use **bold** sparingly, never headings.
`.trim();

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
  const debug = /(?:^|[?&])debug=1/.test(event.rawQuery || event.rawUrl || "");
  const key = geminiKey();

  // Health check: configuration status only. Never calls the model.
  if (event.httpMethod === "GET") {
    const wantsList = /(?:^|[?&])models=1/.test(event.rawQuery || event.rawUrl || "");
    if (wantsList && key) {
      try {
        const r = await fetch("https://generativelanguage.googleapis.com/v1beta/models?pageSize=200&key=" + encodeURIComponent(key));
        const d = await r.json();
        const names = (d.models || [])
          .filter((m) => (m.supportedGenerationMethods || []).indexOf("generateContent") !== -1)
          .map((m) => String(m.name || "").replace(/^models\//, ""));
        return json(200, { ok: true, aiConfigured: true, available: names });
      } catch (e) {
        return json(200, { ok: true, aiConfigured: true, listError: String(e && e.message || e).slice(0, 160) });
      }
    }
    return json(200, { ok: true, aiConfigured: !!key, models: MODELS.length });
  }
  if (event.httpMethod !== "POST") return json(405, { error: "Method not allowed" });
  if (!originAllowed(event)) return json(403, { error: "Forbidden" });
  if (!key) return json(503, { error: "AI not configured" });

  const payload = parseBody(event);
  if (!payload) return json(400, { error: "Bad request" });

  const message = String(payload.message || "").slice(0, 1500);
  const history = Array.isArray(payload.history) ? payload.history.slice(-14) : [];

  const contents = [];
  history.forEach((m) => {
    const text = String(m && m.text || "").slice(0, 1500);
    if (text) contents.push({ role: m.role === "user" ? "user" : "model", parts: [{ text }] });
  });
  if (message) {
    const last = contents[contents.length - 1];
    if (!(last && last.role === "user" && last.parts[0].text === message)) {
      contents.push({ role: "user", parts: [{ text: message }] });
    }
  }
  if (!contents.length) return json(400, { error: "Empty" });

  // Attempt matrix: thinking off first (fast, cheap), then a generous budget
  // in case the model insists on reasoning before it writes anything.
  const attempts = [];
  for (const model of MODELS) {
    attempts.push({ model, thinkingBudget: 0, maxOutputTokens: 500 });
    attempts.push({ model, thinkingBudget: 1024, maxOutputTokens: 1600 });
  }

  const tried = [];
  for (const a of attempts) {
    try {
      const out = await callGemini(key, a, contents);
      if (out.text) {
        return json(200, debug ? { reply: out.text, _debug: { used: a.model, tb: a.thinkingBudget, tried } } : { reply: out.text });
      }
      tried.push(a.model + "/tb" + a.thinkingBudget + ": " + (out.why || "empty"));
    } catch (e) {
      tried.push(a.model + "/tb" + a.thinkingBudget + ": " + String(e && e.message || e).slice(0, 90));
    }
  }
  return json(502, { error: "No reply from model", tried: tried.slice(0, 8) });
};

async function callGemini(key, attempt, contents) {
  const body = {
    systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
    contents,
    generationConfig: {
      temperature: 0.6,
      topP: 0.9,
      maxOutputTokens: attempt.maxOutputTokens,
      thinkingConfig: { thinkingBudget: attempt.thinkingBudget }
    },
    safetySettings: ["HARM_CATEGORY_HARASSMENT", "HARM_CATEGORY_HATE_SPEECH",
      "HARM_CATEGORY_SEXUALLY_EXPLICIT", "HARM_CATEGORY_DANGEROUS_CONTENT"]
      .map((category) => ({ category, threshold: "BLOCK_ONLY_HIGH" }))
  };

  const url = "https://generativelanguage.googleapis.com/v1beta/models/" +
    encodeURIComponent(attempt.model) + ":generateContent?key=" + encodeURIComponent(key);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20000);
  let res;
  try {
    res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: controller.signal
    });
  } finally { clearTimeout(timer); }

  if (!res.ok) {
    const t = await res.text().catch(() => "");
    throw new Error("HTTP " + res.status + " " + t.slice(0, 120));
  }
  const data = await res.json();
  return { text: extractText(data), why: finishReason(data) };
}

/* Join every non-thought text part. Reading parts[0] returns empty when the
   model emits a thought part first. */
function extractText(data) {
  const cand = data && data.candidates && data.candidates[0];
  const parts = cand && cand.content && cand.content.parts;
  if (!Array.isArray(parts)) return "";
  return parts
    .filter((p) => p && typeof p.text === "string" && p.thought !== true)
    .map((p) => p.text)
    .join("")
    .trim();
}

function finishReason(data) {
  const cand = data && data.candidates && data.candidates[0];
  if (cand && cand.finishReason) return "finishReason=" + cand.finishReason;
  if (data && data.promptFeedback && data.promptFeedback.blockReason) {
    return "blocked=" + data.promptFeedback.blockReason;
  }
  return "empty";
}

/* event.body is not always pre-parsed, and may be base64 encoded. */
function parseBody(event) {
  try {
    if (event.body && typeof event.body === "object") return event.body;
    let raw = event.body || "";
    if (event.isBase64Encoded && raw) raw = Buffer.from(raw, "base64").toString("utf8");
    if (!raw) return {};
    if (raw.length > 60000) return null;
    return JSON.parse(raw);
  } catch (e) { return null; }
}

function originAllowed(event) {
  const h = event.headers || {};
  const src = h.origin || h.Origin || h.referer || h.Referer || "";
  if (!src) return true; // same-origin fetches may omit it
  try {
    const host = new URL(src).hostname;
    return ALLOWED_HOSTS.some((a) => host === a || host.endsWith("." + a) || host.endsWith(".netlify.app"));
  } catch (e) { return false; }
}

function json(statusCode, obj) {
  return {
    statusCode,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
    body: JSON.stringify(obj)
  };
}
