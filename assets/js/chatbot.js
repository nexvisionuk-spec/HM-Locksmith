/* ==========================================================================
   H&M AI Assistant ("Harry") — AI-first chat with automatic lead capture
   --------------------------------------------------------------------------
   Design rules:
   - EVERY customer message goes to the AI. There is no scripted interrogation
     on the main path; Harry answers first and collects details naturally.
   - Quick-reply chips start a real conversation, they are not form fields.
   - The scripted flow exists ONLY as a fallback if /api/chat is unreachable,
     so a lead is never lost.
   - As soon as a phone number appears, the enquiry is emailed to the team
     automatically. The customer never has to tap anything.

   Debug: add ?hmchatdebug=1 to the URL to see real HTTP status + server error
   inside the chat bubble.
   ========================================================================== */
(function () {
  "use strict";

  var CONFIG = {
    chatEndpoint: "/api/chat",
    leadEndpoint: "/api/lead",
    whatsapp: "447956128990",
    phone: "+442031051145",
    phoneLabel: "0203 105 1145",
    businessName: "The H&M Group"
  };

  var DEBUG = /[?&]hmchatdebug=1/.test(location.search);

  /* Chips that open a real conversation rather than ask for form fields */
  var OPENERS = [
    "I'm locked out",
    "My uPVC door won't lock",
    "I want a quote for building work",
    "Something else"
  ];

  /* Fallback-only scripted capture (used if the AI endpoint is down) */
  var STEPS = [
    { key: "service", prompt: "No problem — what do you need help with?" },
    { key: "name",    prompt: "Thanks. What's your name?" },
    { key: "phone",   prompt: "And the best number to reach you on?" },
    { key: "area",    prompt: "What's your postcode or area in London?" },
    { key: "details", prompt: "Anything else the team should know?", optional: true }
  ];

  var state = {
    open: false, built: false, busy: false,
    transcript: [],          // {role:'user'|'model', text}
    hints: {},               // anything the fallback flow captured
    leadSent: false,         // fired once a phone number appeared
    leadFinalSent: false,    // fired once more on close
    lastLeadLen: 0,
    fallback: false, stepIndex: 0
  };

  var el = {};

  /* ------------------------------------------------------------- helpers */

  /* Escape everything, then re-allow only **bold** and line breaks.
     Never assign raw model output to innerHTML. */
  function renderMarkup(text) {
    var safe = String(text)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
    safe = safe.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
    safe = safe.replace(/(^|\n)\s*[*-]\s+/g, "$1• ");   // tidy stray bullets
    safe = safe.replace(/\*/g, "");                      // no literal asterisks
    return safe.replace(/\n/g, "<br>");
  }

  var PHONE_RE = /(?:\+44\s?7\d{3}|\(?07\d{3}\)?|\+?44\s?\d{2,4}|\(?0\d{2,4}\)?)[\s.-]?\d{3,4}[\s.-]?\d{3,4}/;

  function hasPhone(text) {
    var m = String(text).match(PHONE_RE);
    if (!m) return false;
    return String(m[0]).replace(/\D/g, "").length >= 10;
  }

  /* ------------------------------------------------------------------ UI */
  function build() {
    if (state.built) return;

    var launch = document.createElement("button");
    launch.className = "hmchat-launch";
    launch.setAttribute("aria-label", "Open chat assistant");
    launch.innerHTML =
      '<span class="ic"><svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 11.5a8.38 8.38 0 0 1-8.5 8.5 8.5 8.5 0 0 1-3.6-.8L3 21l1.9-5.4A8.38 8.38 0 0 1 4 11.5 8.5 8.5 0 0 1 12.5 3 8.38 8.38 0 0 1 21 11.5z"/></svg></span><span class="label-sm">Chat with us</span>';
    launch.addEventListener("click", openPanel);

    var teaser = document.createElement("div");
    teaser.className = "hmchat-teaser";
    teaser.setAttribute("role", "button");
    teaser.setAttribute("tabindex", "0");
    teaser.innerHTML =
      '<button class="hmchat-teaser-x" aria-label="Dismiss">&times;</button>' +
      '<p><strong>👋 Hi, I\'m Harry!</strong><br>Locked out or after a quote? I\'m here 24/7 — tap to chat.</p>';
    teaser.hidden = true;
    teaser.addEventListener("click", function (e) {
      if (e.target.classList.contains("hmchat-teaser-x")) { e.stopPropagation(); dismissTeaser(); return; }
      openPanel();
    });

    var panel = document.createElement("div");
    panel.className = "hmchat panel hmchat-panel";
    panel.setAttribute("role", "dialog");
    panel.setAttribute("aria-label", "H&M chat assistant");
    panel.innerHTML =
      '<div class="hmchat-head">' +
        '<img class="av" src="/assets/images/logo-badge.svg" alt="H&amp;M Group logo" width="46" height="46">' +
        '<div><h4>Harry</h4><p><span class="online"></span> H&amp;M Assistant · online 24/7</p></div>' +
        '<button class="close" aria-label="Close chat">&times;</button>' +
      '</div>' +
      '<div class="hmchat-body" id="hmchatBody" aria-live="polite"></div>' +
      '<div class="hmchat-chips" id="hmchatChips"></div>' +
      '<form class="hmchat-input" id="hmchatForm">' +
        '<input id="hmchatText" type="text" autocomplete="off" placeholder="Ask me anything…" aria-label="Type your message">' +
        '<button type="submit" aria-label="Send">' +
          '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M22 2 11 13M22 2l-7 20-4-9-9-4z"/></svg>' +
        '</button>' +
      '</form>' +
      '<div class="hmchat-foot">Secured &amp; powered by H&amp;M · available 24/7</div>';

    document.body.appendChild(launch);
    document.body.appendChild(panel);
    document.body.appendChild(teaser);

    el.launch = launch; el.teaser = teaser; el.panel = panel;
    el.body = panel.querySelector("#hmchatBody");
    el.chips = panel.querySelector("#hmchatChips");
    el.form = panel.querySelector("#hmchatForm");
    el.text = panel.querySelector("#hmchatText");

    panel.querySelector(".close").addEventListener("click", closePanel);
    el.form.addEventListener("submit", function (e) {
      e.preventDefault();
      var v = el.text.value.trim();
      if (!v || state.busy) return;
      el.text.value = "";
      handleUser(v);
    });

    state.built = true;
    maybeShowTeaser();
  }

  function maybeShowTeaser() {
    try { if (sessionStorage.getItem("hmchat-teased")) return; } catch (e) {}
    setTimeout(function () {
      if (state.open || !el.teaser) return;
      el.teaser.hidden = false;
      requestAnimationFrame(function () { el.teaser.classList.add("in"); });
    }, 6000);
  }
  function dismissTeaser() {
    if (!el.teaser) return;
    el.teaser.classList.remove("in");
    el.teaser.hidden = true;
    try { sessionStorage.setItem("hmchat-teased", "1"); } catch (e) {}
  }

  function openPanel() {
    build();
    dismissTeaser();
    state.open = true;
    el.panel.classList.add("is-open");
    if (!state.transcript.length) greet();
    setTimeout(function () { try { el.text.focus(); } catch (e) {} }, 180);
  }

  function closePanel() {
    state.open = false;
    el.panel.classList.remove("is-open");
    sendLead("closed");
  }

  function greet() {
    botSay("Hi, I'm Harry from " + CONFIG.businessName + ". 👋 Ask me anything about locks, security or building work and I'll help — or tell me what's happened and I'll point you the right way.");
    setChips(OPENERS.map(function (label) {
      return { label: label, onClick: function () { handleUser(label); } };
    }));
  }

  function addMsg(text, who) {
    var d = document.createElement("div");
    d.className = "hmchat-msg " + (who === "user" ? "user" : "bot");
    d.innerHTML = renderMarkup(text);
    el.body.appendChild(d);
    el.body.scrollTop = el.body.scrollHeight;
    return d;
  }

  function botSay(text, after) {
    typing(true);
    setTimeout(function () {
      typing(false);
      addMsg(text, "bot");
      state.transcript.push({ role: "model", text: text });
      if (after) after();
    }, 420);
  }

  function typing(on) {
    var existing = el.body.querySelector(".hmchat-typing");
    if (on) {
      if (existing) return;
      var t = document.createElement("div");
      t.className = "hmchat-typing";
      t.innerHTML = "<span></span><span></span><span></span>";
      el.body.appendChild(t);
      el.body.scrollTop = el.body.scrollHeight;
    } else if (existing) {
      existing.remove();
    }
  }

  function setChips(list) {
    clearChips();
    list.forEach(function (c) {
      var b = document.createElement("button");
      b.className = "hmchat-chip" + (c.cls ? " " + c.cls : "");
      b.type = "button";
      b.textContent = c.label;
      b.addEventListener("click", function () { if (!state.busy) c.onClick(); });
      el.chips.appendChild(b);
    });
  }
  function clearChips() { if (el.chips) el.chips.innerHTML = ""; }

  function contactChips() {
    setChips([
      { label: "📲 WhatsApp us", cls: "go", onClick: openWhatsApp },
      { label: "📞 Call " + CONFIG.phoneLabel, cls: "call",
        onClick: function () { location.href = "tel:" + CONFIG.phone; } }
    ]);
  }

  /* -------------------------------------------------------------- flow */
  function handleUser(text) {
    clearChips();
    addMsg(text, "user");
    state.transcript.push({ role: "user", text: text });

    if (hasPhone(text)) state.hints.phone = (text.match(PHONE_RE) || [""])[0].trim();

    if (state.fallback) { fallbackStep(text); return; }
    askAI(text);
  }

  function askAI(text) {
    state.busy = true;
    typing(true);

    var url = CONFIG.chatEndpoint + (DEBUG ? "?debug=1" : "");
    var status = 0;

    fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message: text, history: state.transcript.slice(-14) })
    })
      .then(function (r) {
        status = r.status;
        return r.text().then(function (body) {
          var j = {};
          try { j = JSON.parse(body); } catch (e) { j = { error: body.slice(0, 160) }; }
          if (!r.ok) throw new Error("HTTP " + status + " · " + (j.error || "") + (j.tried ? " · " + j.tried.join(" | ") : ""));
          return j;
        });
      })
      .then(function (j) {
        typing(false); state.busy = false;
        var reply = (j && j.reply) || "";
        if (!reply) throw new Error("HTTP " + status + " · empty reply");
        addMsg(reply, "bot");
        state.transcript.push({ role: "model", text: reply });
        if (DEBUG && j._debug) addMsg("[debug] model=" + j._debug.used + " tb=" + j._debug.tb, "bot");
        contactChips();
        maybeSendLead();
      })
      .catch(function (err) {
        typing(false); state.busy = false;
        if (DEBUG) addMsg("[debug] " + err.message, "bot");
        startFallback();
      });
  }

  /* Scripted capture — only reached when the AI endpoint is unavailable,
     so that an enquiry is still collected rather than lost. */
  function startFallback() {
    if (state.fallback) return;
    state.fallback = true;
    state.stepIndex = 0;
    botSay("I can't reach my assistant right now, but I don't want you stuck — let me take your details and the team will call you back. Or ring us any time on " + CONFIG.phoneLabel + ".", function () {
      botSay(STEPS[0].prompt);
    });
  }

  function fallbackStep(text) {
    var step = STEPS[state.stepIndex];
    if (step) {
      if (!(step.optional && /^skip$/i.test(text))) state.hints[step.key] = text;
      state.stepIndex++;
    }
    if (hasPhone(text)) maybeSendLead();

    var next = STEPS[state.stepIndex];
    if (next) { botSay(next.prompt); return; }

    sendLead("fallback-complete");
    botSay("Thanks — I've passed that to the team and they'll be in touch shortly. For anything urgent, call " + CONFIG.phoneLabel + ".", contactChips);
  }

  /* ------------------------------------------------- automatic lead send */
  function maybeSendLead() {
    if (state.leadSent) return;
    var convo = state.transcript.map(function (m) { return m.text; }).join(" ");
    if (!hasPhone(convo)) return;
    state.leadSent = true;
    state.lastLeadLen = state.transcript.length;
    sendLead("phone-detected");
  }

  function sendLead(reason) {
    if (!state.transcript.length) return;
    // Only two sends: first when the number appears, once more at close if
    // more was said since. Guards stop any possibility of spamming.
    if (reason === "closed") {
      if (!state.leadSent) return;                     // nothing worth sending
      if (state.leadFinalSent) return;
      if (state.transcript.length <= state.lastLeadLen) return;
      state.leadFinalSent = true;
    }
    try {
      fetch(CONFIG.leadEndpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        keepalive: true,                                // survives tab close
        body: JSON.stringify({
          transcript: state.transcript.slice(-40),
          hints: state.hints,
          page: location.pathname,
          reason: reason
        })
      }).then(function (r) {
        if (DEBUG) { r.text().then(function (t) { addMsg("[debug] lead " + r.status + " " + t.slice(0, 200), "bot"); }); }
      }).catch(function (e) { if (DEBUG) addMsg("[debug] lead failed " + e.message, "bot"); });
    } catch (e) { /* never block the UI on the lead call */ }
  }

  function openWhatsApp() {
    var lines = ["Hi, I'd like help from " + CONFIG.businessName + "."];
    if (state.hints.phone) lines.push("My number: " + state.hints.phone);
    var last = state.transcript.filter(function (m) { return m.role === "user"; }).slice(-3)
      .map(function (m) { return m.text; }).join(" / ");
    if (last) lines.push("About: " + last);
    window.open("https://wa.me/" + CONFIG.whatsapp + "?text=" + encodeURIComponent(lines.join("\n")), "_blank");
  }

  /* Last chance to deliver if the tab is closed mid-conversation */
  window.addEventListener("pagehide", function () { sendLead("closed"); });

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", build);
  } else { build(); }
})();
