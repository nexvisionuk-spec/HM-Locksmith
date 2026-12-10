# H&M AI Assistant ("Harry") — setup & maintenance

AI chat widget with automatic lead capture.

| Piece | File |
|---|---|
| Widget | `assets/js/chatbot.js`, `assets/css/chatbot.css` |
| AI proxy | `netlify/functions/chat.js` → `/api/chat` |
| Lead capture | `netlify/functions/lead.js` → `/api/lead` |
| Routing | `netlify.toml` |

---

## 1. Environment variables

Netlify → **Site configuration → Environment variables**. After adding any of
these you must **Trigger deploy → Deploy site**; functions only pick up new
variables on a fresh deploy.

> **Naming:** the canonical names are below, but the functions also accept
> common variations (e.g. `Gemini_API_key`, `Web3form_access_token`) via a
> case-insensitive lookup, because Netlify variable names are case-sensitive
> and a mis-typed name silently disables the assistant.

| Variable | Required | What it does |
|---|---|---|
| `GEMINI_API_KEY` | **yes** | Powers Harry's answers and the lead extraction. Get it at <https://aistudio.google.com/apikey>. Quota is **per Google Cloud project**, so create the key in its own project to keep it separate from any other chatbot. |
| `WEB3FORMS_KEY` | **yes** | Emails each lead. Free key from <https://web3forms.com> — leads go to whichever address you registered the key with. |
| `RESEND_API_KEY` | optional | Alternative email channel. Needs a verified domain. |
| `LEAD_EMAIL_TO` | optional | Recipient for Resend. Defaults to `info@hmlocksmithandsecurity.co.uk`. |
| `LEAD_EMAIL_FROM` | optional | Sender for Resend. Must be on a verified domain. |
| `WHATSAPP_TOKEN`, `WHATSAPP_PHONE_ID`, `WHATSAPP_TO` | optional | WhatsApp delivery via the Meta Cloud API. The code is already written — add all three and it switches on. |

**Every channel is skipped when its variable is absent**, so you can switch
WhatsApp on later without touching the code.

---

## 1b. Enable Netlify form detection (required for leads)

Leads are delivered through the site's own `chatbot-lead` Netlify form. The
form already exists in the HTML, but Netlify ignores HTML forms unless
detection is switched on:

**Site configuration -> Forms -> enable form detection**, then redeploy.

The site previously had `ignore_html_forms: true`, which also meant the
`contact-query`, `book-service` and `newsletter` forms were being ignored.
Turning detection on activates all of them.

Set where the notifications go under **Forms -> Form notifications ->
Add notification -> Email notification**.

Delivery order: **Netlify Forms** first. Web3Forms and Resend are only tried
if that fails, so a working delivery is not reported next to a pointless
error. Web3Forms is built for browser submissions and its API sits behind
Cloudflare, which returns 403 to serverless IPs, so it will not normally
succeed from a function.

Submissions appear under **Forms -> chatbot-lead** and are emailed by the
notification configured there.

## 2. Check it is working

Both endpoints answer `GET` with configuration status and **never call the AI**
(so crawlers can't run up the bill):

```
curl https://thehmgroup.co.uk/api/chat
curl https://thehmgroup.co.uk/api/lead
```

`/api/chat` should return `{"ok":true,"aiConfigured":true,...}`.
If `aiConfigured` is `false`, `GEMINI_API_KEY` is missing or the site has not
been redeployed since you added it.

### Debug mode
Add `?hmchatdebug=1` to any page URL. The real HTTP status, the server error
and every model attempted are printed **inside the chat bubble**. Turn it off
by removing the query string. Leave it off for customers.

---

## 3. How the conversation works

Harry is **AI-first**. Every message goes to the model; he answers the question
first and gathers name, number, area and job details naturally as the chat goes
on. The scripted question flow in `chatbot.js` (`STEPS`) is a **fallback only**,
used when `/api/chat` is unreachable so an enquiry is never lost.

Quick-reply chips (`OPENERS`) are conversation starters, not form fields.

### Automatic lead capture
The customer never has to tap anything:

1. As soon as a phone number appears in the chat, `/api/lead` is called.
2. It asks the model to extract `{name, phone, service, area, urgency, summary}`
   as strict JSON (temperature 0). If that fails, a regex scan picks up the
   phone, email and postcode.
3. A report is emailed — details at the top, full transcript underneath.
4. It fires **once** on the phone number, and at most **once more** when the
   chat closes if anything new was said. Guard flags prevent any further sends.
   `keepalive: true` means it still sends if the tab is closed.

---

## 4. Changing the persona or the services

Edit `SYSTEM_PROMPT` at the top of `netlify/functions/chat.js`. It holds the
real service knowledge and the guardrails (never invent prices, timescales,
guarantees or certifications; never help anyone bypass a lock). Keep those
guardrails in place.

Front-end wording, phone number and WhatsApp number live in `CONFIG` at the top
of `assets/js/chatbot.js`.

**After editing `chatbot.js` you must bump the cache-buster** or returning
visitors keep the old file:

```bash
# bump ?v=N on every page
grep -rl 'chatbot\.js?v=2' --include="*.html" . | xargs sed -i 's#chatbot\.js?v=2#chatbot.js?v=3#g'
```

---

## 5. Known pitfalls (already handled — don't undo these)

1. **Model names get retired.** `MODELS` is a list tried in order, so one dead
   name can't take the assistant down.
2. **Thinking models return an empty reply if starved.** Each model is tried
   with thinking off first, then with a larger budget.
3. **Read every text part.** Parts flagged `thought:true` are filtered out and
   the rest joined — reading `parts[0]` returns empty.
4. **`event.body` isn't always parsed** and may be base64; `parseBody()` handles
   both and caps the payload size.
5. **Browsers cache the script** — hence `?v=N`.
6. **Replies are rendered safely.** HTML is escaped first, then only `**bold**`
   and line breaks are re-allowed. No raw `innerHTML`, and no stray asterisks
   shown to customers.
7. **Requests are origin-checked** against the site's own domains.
