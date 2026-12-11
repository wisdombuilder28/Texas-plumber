/* N.D. Flow - AI assistant widget (the chat window).

   Loaded on every public page by nav.js (see ENABLE_CHAT there). It talks to two endpoints on this same site and to nothing else:
     GET  /api/chat   public settings: phone number, service list, consent wording, and whether the AI is switched on
     POST /api/chat   one question -> one answer. The server removes phone numbers, emails, links and names from what you
                      type before the AI provider sees anything, and it answers emergencies itself without the AI.
     POST /api/lead   the "Send my details" form. Contact details only ever travel here, never through the chat.
   There are no keys, no secrets and no third-party requests in this file. Nothing here can talk to the database.

   What is kept in the browser, and when (see "this-tab memory" below): the conversation lives in this tab's sessionStorage for
   at most 2 hours, a visitor's message is written there only AFTER the server has answered it, and never as typed if it holds a
   phone number, email address, link, street address or name. A request that fails leaves nothing of that message in storage.

   const/let only. No innerHTML: the visitor's text, the assistant's text and messages from the server all go onto the page
   as plain text (textContent / text nodes), so nothing a visitor or the AI writes can ever become markup. */
(() => {
  "use strict";

  if (window.NDFlowChat) return; // already running (script included twice)
  if (/^\/admin(\/|$)/.test(location.pathname)) return; // never on the admin pages

  // ------------------------------------------------------------------ settings
  const API_CHAT = "/api/chat";
  const API_LEAD = "/api/lead";

  // Used until (or unless) the server's settings arrive, so Call and WhatsApp always work, even when everything else fails.
  const FALLBACK_BUSINESS = {
    phoneDisplay: "+234 901 683 6967",
    phoneTel: "+2349016836967",
    whatsappUrl: "https://wa.me/2349016836967",
  };
  // Only shown if the settings request fails; the server's own list replaces it as soon as it is available.
  const FALLBACK_SERVICES = [
    { id: "general_plumbing", label: "General Plumbing" },
    { id: "pipe_installation", label: "Pipe Installation" },
    { id: "leak_detection_repair", label: "Leak Detection & Repair" },
    { id: "bathroom_kitchen", label: "Bathroom & Kitchen Plumbing" },
    { id: "water_heater", label: "Water Heater Installation" },
    { id: "drain_cleaning", label: "Drain Cleaning" },
    { id: "toilet", label: "Toilet Installation & Repair" },
    { id: "emergency", label: "Emergency Plumbing" },
    { id: "maintenance", label: "Maintenance Services" },
    { id: "diaspora_global", label: "Diaspora & Global Projects" },
    { id: "other", label: "Other" },
  ];

  const MAX_MESSAGE_CHARS = 600; // replaced by the server's figure
  const HISTORY_SENT = 10; // messages sent with each question (the server uses fewer)
  const HISTORY_KEPT = 24;
  const CHAT_TIMEOUT_MS = 35000;
  const LEAD_TIMEOUT_MS = 20000;
  const SETTINGS_TIMEOUT_MS = 10000;
  const STORE_KEY = "ndflow-chat-v1"; // this tab only (sessionStorage); never leaves the browser
  const STORE_TTL_MS = 2 * 60 * 60 * 1000; // a saved chat is deleted this long after it was FIRST saved (new messages don't restart the clock)
  const SHORT_SCREEN_PX = 520; // below this (a phone with the keyboard open) the footer notes are hidden
  const COMPACT_SCREEN_PX = 620; // below this a phone has no room for the page to show around the chat card: the card grows to fill what is visible
  const ACTIONS = ["call", "whatsapp", "lead_form"];
  const REMOVED_NOTE = "[contact details removed]";

  const STARTERS = [
    ["What services do you offer?", "What services do you offer?"],
    ["I have a plumbing problem", "I have a plumbing problem I need help with."],
    ["How much does it cost?", "How much does it cost?"],
    ["It's an emergency", "I have a plumbing emergency."],
  ];

  // ------------------------------------------------------------------ small helpers
  const h = (tag, attrs, kids) => {
    const node = document.createElement(tag);
    if (attrs) {
      for (const key of Object.keys(attrs)) {
        const value = attrs[key];
        if (value === null || value === undefined || value === false) continue;
        if (key === "class") node.className = value;
        else if (key === "text") node.textContent = value;
        else node.setAttribute(key, value === true ? "" : String(value));
      }
    }
    if (kids) for (const kid of [].concat(kids)) if (kid) node.append(kid);
    return node;
  };

  const SVG_NS = "http://www.w3.org/2000/svg";
  const ICONS = {
    chat: ["M7.9 20A9 9 0 1 0 4 16.1L2 22Z"],
    close: ["M18 6 6 18", "m6 6 12 12"],
    send: ["m22 2-7 20-4-9-9-4Z", "M22 2 11 13"],
    phone: [
      "M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7A2 2 0 0 1 22 16.92z",
    ],
    refresh: ["M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8", "M3 3v5h5"],
    back: ["m15 18-6-6 6-6"],
    clipboard: [
      "M9 2h6a1 1 0 0 1 1 1v2a1 1 0 0 1-1 1H9a1 1 0 0 1-1-1V3a1 1 0 0 1 1-1z",
      "M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2",
      "M12 11h4",
      "M12 16h4",
    ],
  };
  const icon = (name, size) => {
    const svg = document.createElementNS(SVG_NS, "svg");
    const attrs = {
      viewBox: "0 0 24 24",
      width: size || 20,
      height: size || 20,
      fill: "none",
      stroke: "currentColor",
      "stroke-width": "2",
      "stroke-linecap": "round",
      "stroke-linejoin": "round",
      "aria-hidden": "true",
      focusable: "false",
    };
    for (const key of Object.keys(attrs)) svg.setAttribute(key, String(attrs[key]));
    for (const d of ICONS[name]) {
      const path = document.createElementNS(SVG_NS, "path");
      path.setAttribute("d", d);
      svg.appendChild(path);
    }
    return svg;
  };

  const media = (query) => window.matchMedia(query).matches;
  const isSheet = () => media("(max-width: 639.98px)"); // phones: the chat is a floating card with the page dimmed behind it (it behaves like a dialog)
  const isTouch = () => media("(pointer: coarse)");
  const digitsOf = (value) => String(value || "").replace(/\D/g, "");
  const track = (name, params) => {
    // Same Google Analytics hook the rest of the site uses (motion.js). Names and channels only, never any text.
    try {
      if (typeof window.gtag === "function") window.gtag("event", name, params || {});
    } catch (_) {
      /* analytics must never break the chat */
    }
  };

  // ------------------------------------------------------------------ state
  const state = {
    open: false,
    mode: "chat", // "chat" | "lead"
    business: { ...FALLBACK_BUSINESS },
    services: FALLBACK_SERVICES.slice(),
    consent: null, // { version, text } - only ever taken from the server
    settingsLoaded: false,
    aiReady: true, // assumed until the server says otherwise
    maxChars: MAX_MESSAGE_CHARS,
    online: navigator.onLine !== false,
    log: [], // what is on screen: { who, text, urgent, persist, confirmed, transient, greeting }
    history: [], // what the assistant has been told: { role, content, persist, confirmed }
    storedAt: 0, // when this chat was first written to this tab's storage (0 = nothing is saved)
    known: { service: null, issue: null, city: null },
    ready: false,
    urgent: false,
    leadSent: false,
    busy: false,
    submitting: false,
    submissionId: null,
    lastAttempt: "",
    settingsPromise: null,
    retry: null, // { node, timer }
    hint: { owner: "", text: "" },
  };
  const ui = {};
  let form = null; // the enquiry form, built on first use

  // ------------------------------------------------------------------ cleaning what comes back
  const cleanText = (value, max) => (typeof value === "string" ? value.replace(/\u0000/g, "").slice(0, max) : "");

  const cleanKnown = (raw) => {
    const known = { service: null, issue: null, city: null };
    if (!raw || typeof raw !== "object") return known;
    if (typeof raw.service === "string" && /^[a-z_]{2,40}$/.test(raw.service)) known.service = raw.service;
    if (typeof raw.issue === "string" && raw.issue.trim()) known.issue = raw.issue.trim().slice(0, 200);
    if (typeof raw.city === "string" && raw.city.trim()) known.city = raw.city.trim().slice(0, 60);
    return known;
  };

  const serviceLabel = (id) => {
    const found = state.services.find((s) => s.id === id);
    return found ? found.label : "";
  };

  // ------------------------------------------------------------------ contact links
  const telHref = () => "tel:" + state.business.phoneTel;

  function whatsappText() {
    const k = state.known;
    const parts = ["Hello N.D. Flow, I found you on your website."];
    const service = serviceLabel(k.service);
    const need = [k.issue, service && k.service !== "other" ? "(" + service + ")" : ""].filter(Boolean).join(" ");
    if (need) parts.push("I need help with: " + need + (k.city ? " in " + k.city : "") + ".");
    return parts.join(" ").slice(0, 400);
  }
  const whatsappHref = () => state.business.whatsappUrl + "?text=" + encodeURIComponent(whatsappText());

  function refreshContactLinks() {
    if (!ui.callLink) return;
    ui.callLink.setAttribute("href", telHref());
    ui.waLink.setAttribute("href", whatsappHref());
    ui.actions.classList.toggle("ndc-actions--urgent", state.urgent);
  }

  // The company's own number inside a message becomes a tap-to-call link; any other number stays plain text.
  const PHONE_LIKE = /\+?\d[\d\s().-]{7,18}\d/g;
  function appendRichText(node, text) {
    const phone = digitsOf(state.business.phoneTel);
    const official = new Set([phone, phone.startsWith("234") ? "0" + phone.slice(3) : phone, phone.startsWith("234") ? phone.slice(3) : phone]);
    let last = 0;
    PHONE_LIKE.lastIndex = 0;
    let match = PHONE_LIKE.exec(text);
    while (match) {
      if (official.has(digitsOf(match[0]))) {
        if (match.index > last) node.append(text.slice(last, match.index));
        node.append(h("a", { class: "ndc-phone", href: telHref(), text: match[0] }));
        last = match.index + match[0].length;
      }
      match = PHONE_LIKE.exec(text);
    }
    if (last < text.length) node.append(text.slice(last));
  }

  // ------------------------------------------------------------------ contact details never go into storage
  // The same kinds of pattern the server uses before the AI provider sees a message (api/_lib/safety.js, scrubPII). They are
  // best-effort: a name typed without a lead-in, or digits written in an unusual way, can slip through. That is why storage has
  // a second rule on top of this one: a visitor's message is not written to storage at all until the server has answered it.
  // No look-behind patterns on purpose: older iPhones refuse to run a whole script that contains one.
  const RE_EMAIL = /[a-z0-9._%+\-]+@[a-z0-9\-]+(?:\.[a-z0-9\-]+)*\.[a-z]{2,}/i;
  const RE_EMAIL_SPELLED =
    /\b[\w.+\-]{2,}\s*(?:\(at\)|\[at\]|\{at\}|\bat\b)\s*[\w\-]{2,}\s*(?:\(dot\)|\[dot\]|\{dot\}|\bdot\b|\.)\s*(?:com|net|org|ng|co|io|info|biz|edu|gov)\b/i;
  const RE_LINK = /\b(?:https?:\/\/|www\.)[^\s<>"']+/i;
  const RE_DIGITS = /\d(?:[\s().\-]{0,2}\d){6,}/; // 7 or more digits however they are spaced: phone, account, BVN, card
  const RE_DIGIT_WORDS = /\b(?:(?:zero|oh|one|two|three|four|five|six|seven|eight|nine)[\s,.\-]+){6,}(?:zero|oh|one|two|three|four|five|six|seven|eight|nine)\b/i;
  const RE_ADDRESS =
    /\b(?:no\.?|number|plot|block|flat|house)\s*\d+[a-z]?\b[^.\n]{0,40}\b(?:street|st\.?|road|rd\.?|avenue|ave\.?|close|crescent|drive|estate|lane|way|layout|junction|bus\s?stop)\b/i;
  const RE_HONORIFIC = /\b(?:Mr|Mrs|Miss|Ms|Dr|Chief|Engr|Barr|Pastor|Alhaji|Alhaja|Hajia|Prof|Mallam|Evang|Deacon|Elder|Hon)\.?\s+[A-Z][a-z'’\-]{1,24}\b/;
  const RE_NAME_LEADIN = /\b(?:my\s+name\s+is|my\s+name'?s|name\s+is|name\s*:|call\s+me|i\s+am\s+called|i'?m\s+called)\s+([^\n.,;!?()]{1,60})/gi;
  const RE_SELF_INTRO = /\b(?:I am|I'm|Im)\s+([A-Z][a-z'’\-]{1,24})(?:\s+([A-Z][a-z'’\-]{1,24}))?/g;
  const NAME_STOP = new Set(
    (
      "and i im i'm from at in on my the a an is we live living need have am who with calling here for so but because " +
      "back now later tomorrow today tonight asap please soon when if anytime immediately urgently again first after before " +
      "whenever quickly then to of it its it's that this there"
    ).split(" ")
  );
  const SELF_INTRO_STOP = new Set(
    (
      "having looking trying calling writing searching currently in at on from here there not so very just still also now sorry " +
      "afraid worried scared stuck desperate interested new a an the with living based located planning thinking wondering asking " +
      "getting seeing experiencing facing dealing needing wanting hoping going coming moving renting building renovating owner " +
      "tenant landlord homeowner customer client plumber manager agent sure ok okay fine good well happy glad available free busy " +
      "confused lost unsure urgent sorry"
    ).split(" ")
  );

  // true when the text looks like it holds a phone number, email address, link, street address or a name
  function hasContactDetails(input) {
    let s = String(input || "");
    try {
      s = s.normalize("NFKC"); // full-width digits become plain digits, as on the server
    } catch (_) {
      /* keep as is */
    }
    s = s
      .replace(/[\u200B-\u200F\u2028\u2029\u202A-\u202E\u2060-\u2064\uFEFF]/g, "") // invisible characters can't be used to hide a number
      .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g, " ")
      .replace(/[‘’ʼ`]/g, "'"); // "I’m Chidi" with a curly apostrophe is still a name
    if (RE_EMAIL.test(s) || RE_EMAIL_SPELLED.test(s) || RE_LINK.test(s) || RE_DIGITS.test(s) || RE_DIGIT_WORDS.test(s) || RE_ADDRESS.test(s) || RE_HONORIFIC.test(s)) return true;
    for (const m of s.matchAll(RE_NAME_LEADIN)) {
      const first = (m[1].trim().split(/\s+/)[0] || "").toLowerCase().replace(/[^a-z'’\-]/g, "");
      if (first && !NAME_STOP.has(first)) return true;
    }
    for (const m of s.matchAll(RE_SELF_INTRO)) {
      if (!SELF_INTRO_STOP.has(m[1].toLowerCase())) return true;
    }
    return false;
  }
  // What may be written to storage for a visitor's message: the text itself only if it holds no contact details.
  const storable = (text) => (hasContactDetails(text) ? REMOVED_NOTE : text);

  // ------------------------------------------------------------------ this-tab memory (so a page change doesn't wipe the chat)
  // What is kept, where, and for how long:
  //   - In this tab's sessionStorage only: it is deleted when the tab is closed and is never sent anywhere.
  //   - For at most STORE_TTL_MS (2 hours) from the first time the chat was saved. New messages do not restart that clock. A chat
  //     that is too old is DELETED (not just ignored) the next time any page loads, and by a timer if the tab is left open.
  //   - A visitor's message is written only after the server has answered it successfully. While it is on its way, or if the
  //     request fails, times out or is refused, it exists on screen and in memory only (so "Try again" works), never in storage.
  //   - Even then it is written as typed only if it holds no contact details (hasContactDetails); otherwise as a short note.
  let expiryTimer = null;
  function scheduleExpiry() {
    clearTimeout(expiryTimer);
    expiryTimer = null;
    if (!state.storedAt) return;
    const wait = Math.max(1000, state.storedAt + STORE_TTL_MS - Date.now() + 1000);
    expiryTimer = setTimeout(() => {
      expiryTimer = null;
      try {
        sessionStorage.removeItem(STORE_KEY);
      } catch (_) {
        /* nothing to do */
      }
    }, wait);
  }

  const store = {
    // -> the saved chat, or null when there is none, it is too old, or it can't be used. A chat that is too old or unusable is
    //    deleted here. Anything an older version of this file saved with contact details in it is cleaned and marked for rewriting.
    read() {
      let raw = null;
      try {
        raw = sessionStorage.getItem(STORE_KEY);
      } catch (_) {
        return null;
      }
      if (!raw) return null;
      try {
        const data = JSON.parse(raw);
        const now = Date.now();
        // v2 records when the chat was first saved (c). v1 (older versions of this file) only recorded the last save (t).
        const first = data && (data.v === 2 ? data.c : data.v === 1 ? data.t : null);
        if (typeof first !== "number" || now - first > STORE_TTL_MS || first > now + 60 * 1000) {
          store.clear();
          return null;
        }
        let rewrite = data.v !== 2;
        const text = (who, value) => {
          const clipped = cleanText(value, 1500);
          if (who === "user" && hasContactDetails(clipped)) {
            rewrite = true;
            return REMOVED_NOTE;
          }
          return clipped;
        };
        const log = (Array.isArray(data.log) ? data.log : [])
          .slice(-60)
          .map((i) => (i && ["user", "bot", "notice", "ok"].includes(i.who) && typeof i.text === "string" ? { who: i.who, text: text(i.who, i.text), urgent: i.urgent === true, confirmed: true } : null))
          .filter(Boolean);
        const history = (Array.isArray(data.history) ? data.history : [])
          .slice(-HISTORY_KEPT)
          .map((m) => (m && (m.role === "user" || m.role === "assistant") && typeof m.content === "string" ? { role: m.role, content: text(m.role, m.content), confirmed: true } : null))
          .filter(Boolean);
        if (!log.some((i) => i.who === "user")) {
          store.clear();
          return null;
        }
        return { log, history, known: cleanKnown(data.known), ready: data.ready === true, urgent: data.urgent === true, leadSent: data.leadSent === true, storedAt: first, rewrite };
      } catch (_) {
        store.clear(); // unreadable: remove it rather than leave it behind
        return null;
      }
    },
    write() {
      try {
        // Only visitor messages the server has answered are kept (confirmed). Notices about errors and the greeting never are.
        const kept = state.log.filter((i) => !i.transient && !i.greeting && (i.who !== "user" || i.confirmed === true));
        if (!kept.some((i) => i.who === "user")) {
          sessionStorage.removeItem(STORE_KEY);
          state.storedAt = 0;
          scheduleExpiry();
          return;
        }
        const now = Date.now();
        if (!state.storedAt) state.storedAt = now;
        if (now - state.storedAt > STORE_TTL_MS) {
          sessionStorage.removeItem(STORE_KEY); // the allowed time is up: the chat stays on screen but is no longer kept
          return;
        }
        sessionStorage.setItem(
          STORE_KEY,
          JSON.stringify({
            v: 2,
            c: state.storedAt,
            t: now,
            // A message that held contact details is saved as a note, never as the visitor typed it.
            log: kept.map((i) => ({ who: i.who, text: i.who === "user" ? storable(i.persist || i.text) : i.text, urgent: i.urgent === true })),
            history: state.history
              .filter((m) => m.role !== "user" || m.confirmed === true)
              .map((m) => ({ role: m.role, content: m.role === "user" ? storable(m.persist || m.content) : m.content })),
            known: state.known,
            ready: state.ready,
            urgent: state.urgent,
            leadSent: state.leadSent,
          })
        );
        scheduleExpiry();
      } catch (_) {
        /* private mode or storage full: the chat simply won't survive a page change */
      }
    },
    clear() {
      state.storedAt = 0;
      scheduleExpiry();
      try {
        sessionStorage.removeItem(STORE_KEY);
      } catch (_) {
        /* nothing to do */
      }
    },
  };

  // ------------------------------------------------------------------ network
  async function timedFetch(url, options, ms) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), ms);
    try {
      return await fetch(url, { ...options, signal: controller.signal, cache: "no-store" });
    } finally {
      clearTimeout(timer);
    }
  }
  const readJson = async (res) => {
    try {
      return await res.json();
    } catch (_) {
      return null;
    }
  };
  const retryAfterOf = (res, data) => {
    const fromBody = data && Number.isFinite(data.retryAfterSec) ? data.retryAfterSec : 0;
    const header = Number(res && res.headers && res.headers.get && res.headers.get("Retry-After"));
    const wait = fromBody || (Number.isFinite(header) ? header : 0);
    return Math.max(0, Math.min(120, Math.round(wait)));
  };

  function applySettings(data) {
    const b = data.business;
    if (b && typeof b === "object") {
      if (typeof b.phoneTel === "string" && /^\+?\d{7,15}$/.test(b.phoneTel)) state.business.phoneTel = b.phoneTel;
      if (typeof b.phoneDisplay === "string" && b.phoneDisplay.length > 0 && b.phoneDisplay.length <= 30) state.business.phoneDisplay = b.phoneDisplay;
      if (typeof b.whatsappUrl === "string" && /^https:\/\/wa\.me\/\d{7,15}$/.test(b.whatsappUrl)) state.business.whatsappUrl = b.whatsappUrl;
    }
    if (Array.isArray(data.services)) {
      const list = data.services
        .filter((s) => s && typeof s.id === "string" && /^[a-z_]{2,40}$/.test(s.id) && typeof s.label === "string" && s.label.length > 0 && s.label.length <= 60)
        .map((s) => ({ id: s.id, label: s.label }));
      if (list.length) state.services = list;
    }
    const c = data.consent;
    if (c && typeof c.version === "string" && c.version.length <= 40 && typeof c.text === "string" && c.text.length >= 10 && c.text.length <= 400) {
      state.consent = { version: c.version, text: c.text };
    }
    if (data.limits && Number.isFinite(data.limits.maxMessageChars)) {
      state.maxChars = Math.max(50, Math.min(2000, Math.floor(data.limits.maxMessageChars)));
      if (ui.input) ui.input.maxLength = state.maxChars;
    }
    state.aiReady = data.aiReady !== false;
    state.settingsLoaded = true;
  }

  // -> true when the server's settings are loaded (now or earlier); false when they could not be fetched.
  function loadSettings() {
    if (state.settingsLoaded) return Promise.resolve(true);
    if (state.settingsPromise) return state.settingsPromise;
    state.settingsPromise = (async () => {
      try {
        const res = await timedFetch(API_CHAT, { method: "GET", headers: { Accept: "application/json" } }, SETTINGS_TIMEOUT_MS);
        const data = await readJson(res);
        if (res.ok && data && data.ok === true) {
          applySettings(data);
          refreshContactLinks();
          refreshGreeting();
          updateBanner();
          updateComposer();
          return true;
        }
      } catch (_) {
        /* offline or slow: the fallbacks stay in place and we try again next time */
      }
      return false;
    })().then((ok) => {
      if (!ok) state.settingsPromise = null; // allow another attempt later
      return ok;
    });
    return state.settingsPromise;
  }

  // ------------------------------------------------------------------ building the window
  function iconButton(name, label, act) {
    return h("button", { type: "button", class: "ndc-iconbtn", "data-act": act, "aria-label": label }, [icon(name, 20)]);
  }

  function build() {
    const root = h("div", { class: "ndc-root" });

    ui.launcher = h("button", { type: "button", class: "ndc-launcher", "aria-haspopup": "dialog", "aria-expanded": "false" }, [icon("chat", 20), h("span", { text: "Ask our assistant" })]);

    ui.panel = h("section", { class: "ndc-panel", role: "dialog", "aria-modal": "false", "aria-labelledby": "ndc-title", tabindex: "-1", hidden: true });

    ui.back = iconButton("back", "Back to chat", "back");
    ui.back.hidden = true;
    ui.reset = iconButton("refresh", "Start a new conversation", "reset");
    ui.closeBtn = iconButton("close", "Close chat", "close");
    const head = h("header", { class: "ndc-head" }, [
      ui.back,
      h("div", { class: "ndc-head-text" }, [
        h("h2", { class: "ndc-title", id: "ndc-title", text: "N.D. Flow Assistant" }),
        h("span", { class: "ndc-sub", text: "AI assistant · can make mistakes" }),
      ]),
      ui.reset,
      ui.closeBtn,
    ]);

    ui.banner = h("div", { class: "ndc-banner", role: "status", hidden: true });
    ui.log = h("div", { class: "ndc-log", role: "log", "aria-live": "polite", "aria-label": "Conversation", tabindex: "0" });

    ui.callLink = h("a", { class: "ndc-act", "data-act": "call", href: telHref() }, [icon("phone", 18), h("span", { text: "Call" })]);
    ui.waLink = h("a", { class: "ndc-act ndc-wa", "data-act": "whatsapp", href: whatsappHref(), target: "_blank", rel: "noopener noreferrer" }, [icon("chat", 18), h("span", { text: "WhatsApp" })]);
    ui.leadBtn = h("button", { type: "button", class: "ndc-act is-primary", "data-act": "lead_form" }, [icon("clipboard", 18), h("span", { text: "Send my details" })]);
    ui.actions = h("div", { class: "ndc-actions", role: "group", "aria-label": "Contact the team" }, [ui.callLink, ui.waLink, ui.leadBtn]);

    ui.input = h("textarea", {
      class: "ndc-input",
      id: "ndc-input",
      rows: "1",
      maxlength: String(state.maxChars),
      enterkeyhint: "send",
      autocomplete: "off",
      autocapitalize: "sentences",
      placeholder: "Type your question…",
      "aria-label": "Your message",
    });
    ui.sendBtn = h("button", { type: "submit", class: "ndc-send", "aria-label": "Send message" }, [icon("send", 20)]);
    ui.composer = h("form", { class: "ndc-composer", novalidate: true }, [ui.input, ui.sendBtn]);

    ui.hint = h("p", { class: "ndc-hint", "aria-live": "polite" });
    ui.privacy = h("p", {
      class: "ndc-privacy",
      text: "Please don't type phone numbers or emails here: use “Send my details”. Answers come from an AI and can be wrong, so for anything urgent, call us.",
    });
    ui.lead = h("section", { class: "ndc-lead", "aria-label": "Send your details to the team", hidden: true });

    ui.panel.append(head, ui.banner, ui.log, ui.actions, ui.composer, ui.hint, ui.privacy, ui.lead);
    root.append(ui.launcher, ui.panel);
    document.body.append(root);
    ui.root = root;
  }

  // ------------------------------------------------------------------ the conversation view
  function reveal(node) {
    const box = ui.log.getBoundingClientRect();
    const rect = node.getBoundingClientRect();
    if (rect.height + 24 > box.height) ui.log.scrollTop += rect.top - box.top - 12; // taller than the window: start of the message
    else if (rect.bottom + 12 > box.bottom) ui.log.scrollTop += rect.bottom + 12 - box.bottom;
  }
  const scrollToEnd = () => {
    ui.log.scrollTop = ui.log.scrollHeight;
  };

  function renderItem(item) {
    const cls = { user: "ndc-msg--user", bot: "ndc-msg--bot", notice: "ndc-msg--notice", ok: "ndc-msg--ok" }[item.who] || "ndc-msg--bot";
    const node = h("div", { class: "ndc-msg " + cls + (item.urgent ? " ndc-msg--urgent" : "") });
    if (item.who === "user") node.textContent = item.text;
    else appendRichText(node, item.text);
    ui.log.append(node);
    return node;
  }

  function addMessage(item) {
    state.log.push(item);
    const node = renderItem(item);
    reveal(node);
    store.write();
    return node;
  }

  function leadChip(ready) {
    const chip = h("button", { type: "button", class: "ndc-chip ndc-chip--gold", text: ready ? "Send my details to the team" : "Send my details" });
    chip.addEventListener("click", showLead);
    return h("div", { class: "ndc-starters" }, [chip]);
  }

  function showTyping() {
    const node = h("div", { class: "ndc-typing", role: "status" }, [h("span", { class: "ndc-sr", text: "The assistant is typing" }), h("i"), h("i"), h("i")]);
    ui.log.append(node);
    reveal(node);
    return node;
  }

  const greetingText = () =>
    state.aiReady
      ? "Hi, I'm the N.D. Flow AI assistant. I can answer questions about our plumbing services and help you send a request to the team. What can I help you with?"
      : "Hi! The chat assistant isn't available right now, but you can still reach the N.D. Flow team: call or WhatsApp us, or tap “Send my details” and they'll get back to you.";

  function removeStarters() {
    if (ui.starters) {
      ui.starters.remove();
      ui.starters = null;
    }
  }

  function renderStarters() {
    removeStarters();
    if (!state.aiReady || state.log.some((i) => i.who === "user")) return;
    ui.starters = h("div", { class: "ndc-starters", role: "group", "aria-label": "Suggested questions" });
    for (const [label, text] of STARTERS) {
      const chip = h("button", { type: "button", class: "ndc-chip", text: label });
      chip.addEventListener("click", () => {
        send(text);
        if (!isTouch()) ui.input.focus({ preventScroll: true });
      });
      ui.starters.append(chip);
    }
    ui.log.append(ui.starters);
  }

  // If the settings arrive after the greeting was drawn and say the AI is off, say so in the greeting too.
  function refreshGreeting() {
    const first = state.log[0];
    if (!first || !first.greeting) return;
    const text = greetingText();
    if (first.text === text) return;
    first.text = text;
    const node = ui.log.firstElementChild;
    if (node && node.classList.contains("ndc-msg")) {
      node.replaceChildren();
      appendRichText(node, text);
    }
    renderStarters();
  }

  function renderAll() {
    ui.log.replaceChildren();
    ui.starters = null;
    for (const item of state.log) renderItem(item);
    renderStarters();
    if (state.ready && state.log.length && !state.leadSent) ui.log.append(leadChip(true));
    scrollToEnd();
  }

  function startFresh() {
    state.log = [{ who: "bot", text: greetingText(), greeting: true }];
    state.history = [];
    state.known = { service: null, issue: null, city: null };
    state.ready = false;
    state.urgent = false;
    state.leadSent = false;
    state.storedAt = 0;
    renderAll();
  }

  function setHint(text, tone, owner) {
    state.hint = { owner: owner || "", text: text || "" };
    ui.hint.textContent = text || "";
    if (tone) ui.hint.setAttribute("data-tone", tone);
    else ui.hint.removeAttribute("data-tone");
  }

  function updateBanner() {
    let text = "";
    if (!state.online) text = "You're offline. Messages can't be sent until you're back online, but you can still call us.";
    else if (!state.aiReady) text = "The chat assistant is switched off right now. You can still call, WhatsApp or send your details to the team.";
    ui.banner.textContent = text;
    ui.banner.hidden = !text;
  }

  function updateComposer() {
    const off = !state.aiReady;
    ui.input.disabled = off;
    ui.sendBtn.disabled = off || state.busy;
    ui.input.placeholder = off ? "Chat is off. Use the buttons above." : "Type your question…";
    ui.log.setAttribute("aria-busy", state.busy ? "true" : "false");
    refreshContactLinks();
  }

  const autosize = () => {
    ui.input.style.height = "auto";
    ui.input.style.height = Math.min(ui.input.scrollHeight + 2, 120) + "px";
  };

  // "Try again" under a notice. `wait` seconds of countdown first when the server asked us to hold off.
  function clearRetry() {
    if (!state.retry) return;
    clearInterval(state.retry.timer);
    state.retry.button.remove();
    state.retry = null;
  }
  function addRetry(node, wait) {
    clearRetry();
    let left = Math.max(0, Math.min(60, Math.round(wait || 0)));
    const button = h("button", { type: "button", class: "ndc-retry" });
    const paint = () => {
      button.disabled = left > 0;
      button.textContent = left > 0 ? "Try again in " + left + "s" : "Try again";
    };
    paint();
    const timer = left > 0
      ? setInterval(() => {
          left -= 1;
          paint();
          if (left <= 0) clearInterval(timer);
        }, 1000)
      : null;
    button.addEventListener("click", () => {
      if (state.busy) return;
      clearRetry();
      ask();
    });
    node.append(document.createElement("br"), button);
    state.retry = { node, button, timer };
    reveal(node);
  }

  function dropLastUser() {
    for (let i = state.history.length - 1; i >= 0; i--) {
      if (state.history[i].role === "user") {
        state.history.splice(i, 1);
        break;
      }
    }
  }
  // The server has answered the newest visitor message successfully, so from now on it may be kept in storage (never before:
  // see "this-tab memory"). `serverRemoved` is the server's own report that it had to strip contact details from it. Either that,
  // or this file's own check finding contact details, means the message is stored as a short note instead of as typed.
  // Earlier messages that never got an answer (a failed try the visitor did not repeat) stay unconfirmed and are never stored.
  function confirmLastUser(serverRemoved) {
    const mark = (item, textOf) => {
      item.confirmed = true;
      if (serverRemoved || hasContactDetails(textOf(item))) item.persist = REMOVED_NOTE;
    };
    for (let i = state.log.length - 1; i >= 0; i--) {
      if (state.log[i].who === "user") {
        mark(state.log[i], (item) => item.text);
        break;
      }
    }
    for (let i = state.history.length - 1; i >= 0; i--) {
      if (state.history[i].role === "user") {
        mark(state.history[i], (item) => item.content);
        break;
      }
    }
  }

  function setAiReady(value) {
    state.aiReady = value;
    updateBanner();
    updateComposer();
    removeStarters();
  }

  // ------------------------------------------------------------------ asking the assistant
  function send(raw) {
    const text = String(raw || "").trim();
    if (!text || state.busy || !state.aiReady) return;
    if (text.length > state.maxChars) {
      setHint("Please keep each message under " + state.maxChars + " characters.", "warn");
      return;
    }
    removeStarters();
    clearRetry();
    document.querySelectorAll(".ndc-log > .ndc-starters").forEach((n) => n.remove());
    state.history.push({ role: "user", content: text });
    if (state.history.length > HISTORY_KEPT) state.history.splice(0, state.history.length - HISTORY_KEPT);
    addMessage({ who: "user", text });
    ui.input.value = "";
    autosize();
    setHint("");
    ask();
  }

  const phoneNote = () => state.business.phoneDisplay;

  function failNotice(error) {
    const kind = error && error.name === "AbortError" ? "timeout" : navigator.onLine === false ? "offline" : "network";
    const text = {
      offline: "You're offline, so I can't reach the assistant. Your message is still here: tap Try again when you're back online. You can still call us on " + phoneNote() + ".",
      timeout: "The assistant took too long to answer. Please try again, or call us on " + phoneNote() + ".",
      network: "I couldn't reach the assistant. Please check your connection and try again, or call us on " + phoneNote() + ".",
    }[kind];
    addRetry(addMessage({ who: "notice", text, transient: true }), 0);
  }

  function accept(data) {
    const reply = cleanText(data.reply, 1500);
    const urgent = data.urgent === true;
    const actions = Array.isArray(data.actions) ? data.actions.filter((a) => ACTIONS.includes(a)) : [];
    state.known = cleanKnown(data.collected);
    state.ready = data.ready === true;
    if (urgent) state.urgent = true;
    state.history.push({ role: "assistant", content: reply });
    confirmLastUser(data.piiRemoved === true);
    const node = addMessage({ who: "bot", text: reply, urgent });
    if (data.piiRemoved === true) {
      addMessage({
        who: "notice",
        text: "For your privacy I removed contact details from your message. To send them to the team, tap “Send my details”.",
        transient: true,
      });
    }
    if (state.mode === "chat" && !state.leadSent && (state.ready || actions.includes("lead_form"))) {
      const chip = leadChip(state.ready);
      ui.log.append(chip);
      reveal(chip);
    }
    refreshContactLinks();
    store.write();
    return node;
  }

  function reject(res, data) {
    const code = data && typeof data.code === "string" ? data.code : "";
    const message = data && typeof data.error === "string" ? cleanText(data.error, 300) : "";
    const wait = retryAfterOf(res, data);
    const fallback = data && data.fallback && typeof data.fallback.reply === "string" ? cleanText(data.fallback.reply, 800) : "";

    if (code === "ai_not_configured") {
      setAiReady(false);
      addMessage({ who: "notice", text: fallback || "The assistant isn't available right now. You can still call, WhatsApp or send your details.", transient: true });
      return;
    }
    if (fallback) {
      // The AI is busy or down: show the safe message the server wrote (it includes the phone number) and offer a retry.
      addRetry(addMessage({ who: "notice", text: fallback, transient: true }), wait);
      return;
    }
    if (res.status === 429 || code === "rate_limited") {
      const text = message || "You're sending messages very quickly. Please wait a moment and try again.";
      addRetry(addMessage({ who: "notice", text, transient: true }), wait || 20);
      return;
    }
    if (res.status === 400) {
      dropLastUser();
      addMessage({ who: "notice", text: message || "I couldn't read that message. Please try again.", transient: true });
      return;
    }
    addRetry(
      addMessage({ who: "notice", text: "Something went wrong on our side. Please try again in a moment, or call us on " + phoneNote() + ".", transient: true }),
      0
    );
  }

  async function ask() {
    clearRetry();
    state.busy = true;
    updateComposer();
    setHint("");
    const typing = showTyping();
    let res = null;
    let data = null;
    try {
      if (navigator.onLine === false) throw new Error("offline");
      const body = {
        messages: state.history.slice(-HISTORY_SENT).map((m) => ({ role: m.role, content: m.content })),
        known: state.known,
      };
      res = await timedFetch(API_CHAT, { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json" }, body: JSON.stringify(body) }, CHAT_TIMEOUT_MS);
      data = await readJson(res);
    } catch (error) {
      typing.remove();
      state.busy = false;
      updateComposer();
      failNotice(error);
      return;
    }
    typing.remove();
    state.busy = false;
    updateComposer();
    if (res.ok && data && data.ok === true && typeof data.reply === "string" && data.reply.trim()) accept(data);
    else reject(res, data);
  }

  // ------------------------------------------------------------------ the "Send my details" form
  const FIELD_ORDER = ["name", "phone", "email", "location", "service", "message", "consent"];
  const EMAIL_RE = /^[^\s@<>"'`]+@[^\s@<>"'`]+\.[^\s@<>"'`]{2,}$/;
  const METHODS = [
    ["whatsapp", "WhatsApp"],
    ["call", "Phone call"],
    ["email", "Email"],
  ];

  const newSubmissionId = () => {
    const bytes = new Uint8Array(12);
    if (window.crypto && window.crypto.getRandomValues) window.crypto.getRandomValues(bytes);
    else for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
    return "sub_" + Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  };

  function makeField(key, labelText, control, note) {
    const id = "ndc-f-" + key;
    control.id = id;
    control.setAttribute("name", key);
    control.classList.add("ndc-control");
    const err = h("p", { class: "ndc-error", id: "ndc-e-" + key, hidden: true });
    const label = h("label", { for: id }, [labelText]);
    if (note) label.append(" ", h("small", { text: note }));
    return { wrap: h("div", { class: "ndc-field" }, [label, control, err]), control, err, label };
  }

  function buildForm() {
    const f = {};
    const title = h("h3", { id: "ndc-lead-title", tabindex: "-1", text: "Send your details to the team" });
    const intro = h("p", { class: "ndc-lead-note" }, ["Fill in this short form and the N.D. Flow team will contact you. Prefer to talk? "]);
    intro.append(h("a", { class: "ndc-phone", href: telHref(), text: "Call " + state.business.phoneDisplay }), " or ", h("a", { class: "ndc-phone", href: whatsappHref(), target: "_blank", rel: "noopener noreferrer", text: "WhatsApp us" }), ".");
    const prefill = h("p", { class: "ndc-prefill", hidden: true });

    const name = makeField("name", "Your name", h("input", { type: "text", autocomplete: "name", maxlength: "80", required: true }));
    const phone = makeField("phone", "Phone number", h("input", { type: "tel", inputmode: "tel", autocomplete: "tel", maxlength: "40", required: true, placeholder: "Your phone or WhatsApp number" }));
    const email = makeField("email", "Email", h("input", { type: "email", inputmode: "email", autocomplete: "email", maxlength: "120" }), "(optional)");
    const location = makeField("location", "Where is the job?", h("input", { type: "text", autocomplete: "address-level2", maxlength: "100", required: true, placeholder: "City or area" }));
    const select = h("select", { required: true });
    select.append(h("option", { value: "", text: "Choose a service…" }));
    for (const s of state.services) select.append(h("option", { value: s.id, text: s.label }));
    const service = makeField("service", "Service needed", select);
    const message = makeField("message", "What do you need?", h("textarea", { rows: "4", maxlength: "1000", required: true, placeholder: "A few words are enough" }));

    // contact method
    const methodSet = h("fieldset", { class: "ndc-field" }, [h("legend", { text: "How should we contact you?" })]);
    const radios = h("div", { class: "ndc-radios" });
    for (const [value, label] of METHODS) {
      radios.append(h("label", { class: "ndc-radio" }, [h("input", { type: "radio", name: "ndc-method", value, checked: value === "whatsapp" }), label]));
    }
    methodSet.append(radios);

    const urgentBox = h("input", { type: "checkbox", id: "ndc-f-urgent" });
    const urgentWrap = h("div", { class: "ndc-consent" }, [urgentBox, h("label", { for: "ndc-f-urgent", text: "This is urgent. (For an emergency, please call us now: a form can't be answered as fast as a phone call.)" })]);

    const consentBox = h("input", { type: "checkbox", id: "ndc-f-consent", required: true, "aria-describedby": "ndc-e-consent" });
    const consentWrap = h("div", { class: "ndc-consent" }, [consentBox, h("label", { for: "ndc-f-consent", text: state.consent.text })]);
    const consentErr = h("p", { class: "ndc-error", id: "ndc-e-consent", hidden: true });
    const privacy = h("p", { class: "ndc-lead-note", text: "Your details go to the N.D. Flow team only. They are never sent to the AI assistant." });

    const hp = h("input", { type: "text", id: "ndc-f-hp", name: "nd-hp-field", tabindex: "-1", autocomplete: "off" });
    const hpWrap = h("div", { class: "ndc-hp", "aria-hidden": "true" }, [h("label", { for: "ndc-f-hp", text: "Leave this field empty" }), hp]);

    const formError = h("div", { class: "ndc-form-error", role: "alert", hidden: true });
    const backBtn = h("button", { type: "button", class: "ndc-btn ndc-btn--ghost", text: "Back to chat" });
    const submitBtn = h("button", { type: "submit", class: "ndc-btn ndc-btn--gold", text: "Send to the team" });

    const node = h("form", { class: "ndc-form", novalidate: true }, [
      title,
      intro,
      prefill,
      name.wrap,
      phone.wrap,
      email.wrap,
      location.wrap,
      service.wrap,
      message.wrap,
      methodSet,
      urgentWrap,
      consentWrap,
      consentErr,
      privacy,
      hpWrap,
      formError,
      h("div", { class: "ndc-btn-row" }, [backBtn, submitBtn]),
    ]);

    Object.assign(f, {
      node,
      title,
      prefill,
      formError,
      submitBtn,
      backBtn,
      consentWrap,
      fields: { name, phone, email, location, service, message, consent: { control: consentBox, err: consentErr }, urgent: { control: urgentBox }, hp: { control: hp } },
    });
    for (const key of ["name", "phone", "email", "location", "service", "message"]) {
      const control = f.fields[key].control;
      control.addEventListener("input", () => {
        control.dataset.touched = "1";
        if (control.getAttribute("aria-invalid") === "true") clearFieldError(key);
      });
      control.addEventListener("change", () => {
        control.dataset.touched = "1";
      });
    }
    urgentBox.addEventListener("change", () => {
      urgentBox.dataset.touched = "1";
    });
    consentBox.addEventListener("change", () => clearFieldError("consent"));
    node.addEventListener("change", (event) => {
      if (event.target && event.target.name === "ndc-method") clearFieldError("email");
    });
    node.addEventListener("submit", (event) => {
      event.preventDefault();
      submitLead();
    });
    backBtn.addEventListener("click", () => {
      if (!state.submitting) setMode("chat");
    });
    return f;
  }

  function clearFieldError(key) {
    const field = form.fields[key];
    if (!field || !field.err) return;
    field.err.hidden = true;
    field.err.textContent = "";
    if (key === "consent") {
      form.consentWrap.classList.remove("has-error");
      field.control.removeAttribute("aria-invalid");
    } else {
      field.control.removeAttribute("aria-invalid");
      field.control.removeAttribute("aria-describedby");
    }
  }
  function clearErrors() {
    for (const key of FIELD_ORDER) clearFieldError(key);
    form.formError.hidden = true;
    form.formError.replaceChildren();
  }
  function showFieldError(key, message) {
    const field = form.fields[key];
    if (!field || !field.err) return false;
    field.err.textContent = message;
    field.err.hidden = false;
    field.control.setAttribute("aria-invalid", "true");
    field.control.setAttribute("aria-describedby", field.err.id);
    if (key === "consent") form.consentWrap.classList.add("has-error");
    return true;
  }
  function showFormError(text, withContacts) {
    const box = form.formError;
    box.replaceChildren(text);
    if (withContacts) {
      box.append(" You can also ", h("a", { href: telHref(), text: "call " + state.business.phoneDisplay }), " or ", h("a", { href: whatsappHref(), target: "_blank", rel: "noopener noreferrer", text: "WhatsApp us" }), ".");
    }
    box.hidden = false;
    box.scrollIntoView({ block: "nearest" });
  }

  function readForm() {
    const f = form.fields;
    const picked = form.node.querySelector('input[name="ndc-method"]:checked');
    return {
      name: f.name.control.value.trim(),
      phone: f.phone.control.value.trim(),
      email: f.email.control.value.trim(),
      location: f.location.control.value.trim(),
      service: f.service.control.value,
      message: f.message.control.value.trim(),
      contactMethod: picked ? picked.value : "whatsapp",
      urgent: f.urgent.control.checked,
      consent: f.consent.control.checked,
      company: f.hp.control.value,
    };
  }

  // Mirrors what the server checks, so mistakes are caught before sending. The server checks everything again.
  function validate(v) {
    const errors = {};
    if (v.name.length < 2 || v.name.length > 80 || !/\p{L}/u.test(v.name)) errors.name = "Please enter your name.";
    const phoneDigits = digitsOf(v.phone);
    if (!/^[+\d\s().-]+$/.test(v.phone) || phoneDigits.length < 7 || phoneDigits.length > 16) errors.phone = "Please enter a phone number we can reach you on.";
    if (v.email && (v.email.length > 120 || !EMAIL_RE.test(v.email))) errors.email = "That email address doesn't look right.";
    else if (v.contactMethod === "email" && !v.email) errors.email = "Please enter your email so we can reply by email.";
    if (v.location.length < 2 || v.location.length > 100) errors.location = "Please tell us where the job is (city or area).";
    if (!v.service) errors.service = "Please choose a service.";
    if (v.message.length < 5 || v.message.length > 1000) errors.message = "Please describe what you need (a few words is enough).";
    if (!v.consent) errors.consent = "Please tick the box to agree before sending.";
    return errors;
  }

  function applyErrors(errors) {
    let first = null;
    const leftovers = [];
    for (const key of Object.keys(errors)) {
      if (FIELD_ORDER.includes(key) && showFieldError(key, String(errors[key]))) {
        if (!first || FIELD_ORDER.indexOf(key) < FIELD_ORDER.indexOf(first)) first = key;
      } else {
        leftovers.push(String(errors[key]));
      }
    }
    if (leftovers.length) showFormError(leftovers.join(" "), true);
    if (first) form.fields[first].control.focus();
    else if (leftovers.length) form.formError.scrollIntoView({ block: "nearest" });
  }

  function setSubmitting(on) {
    state.submitting = on;
    // While details are on their way, "back" and "new conversation" are switched off so the form can't vanish mid-send.
    ui.back.disabled = on;
    ui.reset.disabled = on;
    if (!form) return; // the form has already been replaced by the "sent" screen
    form.submitBtn.disabled = on;
    form.backBtn.disabled = on;
    form.submitBtn.textContent = on ? "Sending…" : "Send to the team";
    form.node.setAttribute("aria-busy", on ? "true" : "false");
  }

  async function submitLead() {
    if (state.submitting || !form) return;
    clearErrors();
    const values = readForm();
    const errors = validate(values);
    if (Object.keys(errors).length) {
      applyErrors(errors);
      return;
    }
    if (navigator.onLine === false) {
      showFormError("You're offline, so your details can't be sent yet. They are still here: try again when you're back online.", true);
      return;
    }
    // One id per enquiry, reused when the same details are sent again (retry after a bad connection) so the team never gets two.
    const attempt = JSON.stringify([values.name, values.phone, values.email, values.location, values.service, values.message, values.contactMethod, values.urgent]);
    if (!state.submissionId || attempt !== state.lastAttempt) state.submissionId = newSubmissionId();
    state.lastAttempt = attempt;

    const payload = {
      name: values.name,
      phone: values.phone,
      email: values.email,
      location: values.location,
      service: values.service,
      message: values.message,
      contactMethod: values.contactMethod,
      urgent: values.urgent,
      consent: true,
      consentVersion: state.consent.version,
      submissionId: state.submissionId,
      source: state.log.some((i) => i.who === "user") ? "chat" : "form",
      page: location.pathname,
      company: values.company,
    };

    setSubmitting(true);
    try {
      const res = await timedFetch(API_LEAD, { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json" }, body: JSON.stringify(payload) }, LEAD_TIMEOUT_MS);
      const data = await readJson(res);
      if (res.ok && data && data.ok === true) {
        leadSent(values.contactMethod);
        return;
      }
      leadFailed(res, data);
    } catch (error) {
      showFormError(
        error && error.name === "AbortError"
          ? "That took too long. Your details are still here: please try again."
          : "We couldn't send your details. Please check your connection and try again. Your details are still here.",
        true
      );
    } finally {
      setSubmitting(false);
    }
  }

  function leadFailed(res, data) {
    const code = data && typeof data.code === "string" ? data.code : "";
    const message = data && typeof data.error === "string" ? cleanText(data.error, 300) : "";
    if (res.status === 400 && data && data.errors && typeof data.errors === "object") {
      applyErrors(data.errors);
      if (form.formError.hidden) showFormError(message || "Please check the details and try again.", false);
      return;
    }
    if (res.status === 429 || code === "rate_limited") {
      const wait = retryAfterOf(res, data);
      showFormError((message || "You've sent several requests in a short time. Please wait a little and try again.") + (wait ? " (about " + wait + " seconds)" : ""), true);
      return;
    }
    showFormError(message || "Something went wrong and your details weren't sent. Please try again.", true);
  }

  function leadSent(method) {
    track("chat_lead_sent", { source: "chat" });
    state.leadSent = true;
    state.submissionId = null;
    state.lastAttempt = "";
    const how = { whatsapp: "on WhatsApp", call: "by phone", email: "by email" }[method] || "";
    // The form is rebuilt empty next time, so the visitor's details don't linger in the page.
    form = null;
    const title = h("h3", { id: "ndc-lead-title", tabindex: "-1", text: "Your details have been sent" });
    const done = h("div", { class: "ndc-done" }, [
      title,
      h("p", { class: "ndc-lead-note", text: "Thank you. The N.D. Flow team will get in touch with you " + how + "." }),
      h("p", { class: "ndc-lead-note", text: "If your problem can't wait, please call or WhatsApp us now." }),
      h("div", { class: "ndc-btn-row" }, [
        h("a", { class: "ndc-btn ndc-btn--gold", href: telHref(), text: "Call " + state.business.phoneDisplay }),
        h("button", { type: "button", class: "ndc-btn ndc-btn--ghost", text: "Back to chat" }),
      ]),
    ]);
    done.querySelector("button").addEventListener("click", () => setMode("chat"));
    ui.lead.replaceChildren(done);
    title.focus({ preventScroll: true });
    addMessage({ who: "ok", text: "Your details were sent to the team." });
    for (const node of ui.log.querySelectorAll(".ndc-starters")) node.remove();
  }

  function prefillFromChat() {
    const f = form.fields;
    const untouched = (control) => control.dataset.touched !== "1";
    const k = state.known;
    if (k.service && untouched(f.service.control) && [...f.service.control.options].some((o) => o.value === k.service)) f.service.control.value = k.service;
    if (k.issue && untouched(f.message.control) && !f.message.control.value) f.message.control.value = k.issue;
    if (k.city && untouched(f.location.control) && !f.location.control.value) f.location.control.value = k.city;
    if (state.urgent && untouched(f.urgent.control)) f.urgent.control.checked = true;
    const bits = [serviceLabel(k.service), k.city, k.issue].filter(Boolean);
    form.prefill.hidden = bits.length === 0;
    form.prefill.textContent = bits.length ? "From our chat: " + bits.join(" · ") : "";
  }

  function leadMessage(text, withRetry) {
    const box = h("div", { class: "ndc-lead-msg" }, [h("h3", { id: "ndc-lead-title", tabindex: "-1", text: "Send your details to the team" }), h("p", { class: "ndc-lead-note", text })]);
    if (withRetry) {
      const retry = h("button", { type: "button", class: "ndc-btn ndc-btn--gold", text: "Try again" });
      retry.addEventListener("click", showLead);
      box.append(
        h("div", { class: "ndc-btn-row" }, [
          retry,
          h("a", { class: "ndc-btn ndc-btn--ghost", href: telHref(), text: "Call " + state.business.phoneDisplay }),
        ])
      );
    }
    ui.lead.replaceChildren(box);
    return box;
  }

  async function showLead() {
    if (!state.open) open();
    setMode("lead");
    if (!state.consent) {
      leadMessage("Loading the form…", false);
      await loadSettings();
      if (state.mode !== "lead") return;
      if (!state.consent) {
        leadMessage("The form can't load right now. Please check your connection and try again, or call or WhatsApp us instead.", true);
        return;
      }
    }
    if (!form) form = buildForm();
    prefillFromChat();
    ui.lead.replaceChildren(form.node);
    ui.lead.scrollTop = 0;
    form.title.focus({ preventScroll: true });
  }

  // ------------------------------------------------------------------ switching between chat and form
  function setMode(mode) {
    state.mode = mode;
    const lead = mode === "lead";
    for (const node of [ui.log, ui.actions, ui.composer, ui.hint, ui.privacy]) node.hidden = lead;
    ui.lead.hidden = !lead;
    ui.back.hidden = !lead;
    ui.panel.dataset.mode = mode;
    if (!lead) {
      updateComposer();
      scrollToEnd();
      if (state.open && !isTouch() && state.aiReady) ui.input.focus({ preventScroll: true });
    }
  }

  // ------------------------------------------------------------------ open, close, keyboard, layout
  function layout() {
    const vv = window.visualViewport;
    const height = Math.round(vv ? vv.height : window.innerHeight);
    const top = Math.round(vv ? vv.offsetTop : 0);
    ui.root.style.setProperty("--ndc-vh", height + "px");
    ui.root.style.setProperty("--ndc-top", top + "px");
    ui.root.classList.toggle("is-short", height < SHORT_SCREEN_PX);
    ui.root.classList.toggle("is-compact", height < COMPACT_SCREEN_PX);
  }

  function open() {
    if (state.open) return;
    state.open = true;
    ui.panel.hidden = false;
    ui.root.classList.add("is-open");
    ui.launcher.setAttribute("aria-expanded", "true");
    ui.panel.setAttribute("aria-modal", isSheet() ? "true" : "false");
    document.documentElement.classList.add("ndc-open");
    layout();
    track("chat_open", { source: "chat" });
    loadSettings();
    if (state.mode === "chat") {
      scrollToEnd();
      if (isSheet() || isTouch()) ui.panel.focus({ preventScroll: true });
      else if (state.aiReady) ui.input.focus({ preventScroll: true });
    }
  }

  function close(returnFocus) {
    if (!state.open) return;
    state.open = false;
    ui.panel.hidden = true;
    ui.root.classList.remove("is-open");
    ui.launcher.setAttribute("aria-expanded", "false");
    document.documentElement.classList.remove("ndc-open");
    if (returnFocus !== false) ui.launcher.focus({ preventScroll: true });
  }

  function focusables() {
    return [...ui.panel.querySelectorAll('a[href], button, textarea, input, select, [tabindex="0"]')].filter(
      (node) => !node.disabled && node.getAttribute("tabindex") !== "-1" && node.getClientRects().length > 0
    );
  }
  function onPanelKeydown(event) {
    if (event.key === "Escape") {
      event.stopPropagation();
      close();
      return;
    }
    if (event.key === "Tab" && isSheet()) {
      const items = focusables();
      if (!items.length) return;
      const first = items[0];
      const last = items[items.length - 1];
      if (event.shiftKey && (document.activeElement === first || document.activeElement === ui.panel)) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    }
  }

  function resetAll() {
    clearRetry();
    store.clear();
    form = null;
    state.submissionId = null;
    state.lastAttempt = "";
    ui.lead.replaceChildren();
    setHint("");
    startFresh();
    setMode("chat");
    setHint("Conversation cleared.", "", "cleared");
    setTimeout(() => {
      if (state.hint.owner === "cleared") setHint("");
    }, 2500);
  }

  function wire() {
    ui.launcher.addEventListener("click", () => (state.open ? close() : open()));
    ui.closeBtn.addEventListener("click", () => close());
    ui.reset.addEventListener("click", resetAll);
    ui.back.addEventListener("click", () => setMode("chat"));
    ui.leadBtn.addEventListener("click", showLead);
    ui.callLink.addEventListener("click", () => track("contact_choice", { channel: "call", source: "chat" }));
    ui.waLink.addEventListener("click", () => track("contact_choice", { channel: "whatsapp", source: "chat" }));
    ui.composer.addEventListener("submit", (event) => {
      event.preventDefault();
      send(ui.input.value);
    });
    ui.input.addEventListener("keydown", (event) => {
      if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
        event.preventDefault();
        send(ui.input.value);
      }
    });
    ui.input.addEventListener("input", () => {
      autosize();
      const left = state.maxChars - ui.input.value.length;
      if (left <= 80) setHint(left + " characters left", left <= 10 ? "warn" : "", "counter");
      else if (state.hint.owner === "counter") setHint("");
    });
    // Keep the keyboard open when the Send button is tapped.
    ui.sendBtn.addEventListener("mousedown", (event) => event.preventDefault());
    ui.panel.addEventListener("keydown", onPanelKeydown);

    document.addEventListener("click", (event) => {
      const trigger = event.target && event.target.closest ? event.target.closest("[data-open-chat]") : null;
      if (trigger) {
        event.preventDefault();
        open();
      }
    });
    window.addEventListener("online", () => {
      state.online = true;
      updateBanner();
      loadSettings();
    });
    window.addEventListener("offline", () => {
      state.online = false;
      updateBanner();
    });
    const onViewport = () => {
      if (!state.open) return;
      layout();
      if (state.mode === "chat" && document.activeElement === ui.input) scrollToEnd();
    };
    if (window.visualViewport) {
      window.visualViewport.addEventListener("resize", onViewport);
      window.visualViewport.addEventListener("scroll", onViewport);
    }
    window.addEventListener("resize", onViewport);
    window.addEventListener("orientationchange", onViewport);
  }

  // ------------------------------------------------------------------ start
  function init() {
    build();
    wire();
    const saved = store.read();
    if (saved) {
      state.log = [{ who: "bot", text: greetingText(), greeting: true }, ...saved.log];
      state.history = saved.history;
      state.known = saved.known;
      state.ready = saved.ready;
      state.urgent = saved.urgent;
      state.leadSent = saved.leadSent;
      state.storedAt = saved.storedAt;
      renderAll();
      if (saved.rewrite) store.write(); // saved by an older version of this file: rewrite it without anything it shouldn't hold
      scheduleExpiry();
    } else {
      startFresh();
    }
    updateBanner();
    updateComposer();
    layout();
    window.NDFlowChat = Object.freeze({ open, close });
  }

  if (document.body) init();
  else document.addEventListener("DOMContentLoaded", init, { once: true });
})();
