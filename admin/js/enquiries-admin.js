// admin/js/enquiries-admin.js
// The Enquiries inbox: customers who sent their details through the website's chat assistant or form.
//
// Everything comes from /api/enquiries, which checks on the server that you are a signed-in admin (the browser can't
// read the enquiries collection directly: firestore.rules refuses it). Customer text is ALWAYS put on the page as plain
// text, never as HTML, so nothing a visitor types can run in your admin.
//
// Search and filters work on the enquiries already loaded (the newest 50 at a time; "Load older" fetches the next
// 50), so no Firestore index is needed.
import { requireAuth, wireLogout, wireSidebar } from "./auth-guard.js";

wireSidebar();
wireLogout("logout-btn");

const $ = (id) => document.getElementById(id);
const icons = () => window.lucide && window.lucide.createIcons();
const PAGE = 50;
const STATUSES = [
  ["new", "New"],
  ["contacted", "Contacted"],
  ["in_progress", "In progress"],
  ["resolved", "Resolved"],
  ["spam", "Spam"],
];
const STATUS_LABEL = Object.fromEntries(STATUSES);
const OPEN_STATUSES = ["new", "contacted", "in_progress"];
const METHOD_LABEL = { whatsapp: "WhatsApp", call: "Phone call", email: "Email" };
const SOURCE_LABEL = { chat: "Chat assistant", form: "Form" };
const ID_RE = /^enq_[a-f0-9]{28}$/;
const NOTE_MAX = 2000;

const state = {
  user: null,
  items: [],
  next: null,
  loaded: false,
  loading: false,
  lastLoad: 0,
  status: "all",
  urgent: false,
  service: "all",
  q: "",
  drafts: new Map(), // notes typed but not saved yet (kept across refreshes)
  openNotes: new Set(),
  expanded: new Set(), // long messages shown in full
  confirmId: null,
  confirmTimer: null,
};

// ---------- small helpers ----------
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
const ico = (name) => h("i", { "data-lucide": name, class: "icon-sm" });

const parseTime = (iso) => {
  const t = Date.parse(String(iso || "").replace(/(\.\d{3})\d+Z$/, "$1Z")); // Firestore keeps nanoseconds; some browsers only read milliseconds
  return Number.isFinite(t) ? t : null;
};
const absolute = (t) => new Date(t).toLocaleString("en-NG", { day: "numeric", month: "short", year: "numeric", hour: "numeric", minute: "2-digit" });
function ago(t) {
  const seconds = Math.max(0, Math.round((Date.now() - t) / 1000));
  if (seconds < 60) return "Just now";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return minutes + " min ago";
  const hours = Math.round(minutes / 60);
  if (hours < 24) return hours + (hours === 1 ? " hour ago" : " hours ago");
  const days = Math.round(hours / 24);
  if (days < 7) return days + (days === 1 ? " day ago" : " days ago");
  return absolute(t);
}

const prettyPhone = (p) => {
  const m = /^\+234(\d{3})(\d{3})(\d{4})$/.exec(p);
  return m ? "+234 " + m[1] + " " + m[2] + " " + m[3] : p;
};
const firstName = (name) => String(name || "").trim().split(/\s+/)[0] || "";
const telLink = (p) => (/^\+?\d{7,16}$/.test(p) ? "tel:" + p : "");
function whatsappLink(item) {
  if (!/^\+\d{7,15}$/.test(item.phone)) return ""; // wa.me needs the country code
  const topic = (item.serviceLabel || "plumbing").toLowerCase();
  const text = "Hello " + firstName(item.name) + ", this is N.D. Flow Plumbing Co. about your " + topic + " enquiry" + (item.location ? " in " + item.location : "") + ".";
  return "https://wa.me/" + item.phone.slice(1) + "?text=" + encodeURIComponent(text);
}
function mailLink(item) {
  if (!/^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/.test(item.email)) return ""; // anything stranger is shown as text only
  const subject = "Your plumbing enquiry - N.D. Flow Plumbing Co.";
  const body = "Hello " + firstName(item.name) + ",\n\nThank you for contacting N.D. Flow Plumbing Co. about your enquiry.\n\n";
  return "mailto:" + item.email + "?subject=" + encodeURIComponent(subject) + "&body=" + encodeURIComponent(body);
}

// Only what the page needs, with the right types, whatever the server sent.
function clean(raw) {
  if (!raw || typeof raw.id !== "string" || !ID_RE.test(raw.id)) return null;
  const s = (v) => (typeof v === "string" ? v : "");
  return {
    id: raw.id,
    name: s(raw.name),
    phone: s(raw.phone),
    email: s(raw.email),
    location: s(raw.location),
    service: s(raw.service),
    serviceLabel: s(raw.serviceLabel),
    message: s(raw.message),
    contactMethod: METHOD_LABEL[raw.contactMethod] ? raw.contactMethod : "whatsapp",
    urgent: raw.urgent === true,
    source: SOURCE_LABEL[raw.source] ? raw.source : "chat",
    status: STATUS_LABEL[raw.status] ? raw.status : "new",
    notes: s(raw.notes),
    consent: raw.consent === true,
    consentVersion: s(raw.consentVersion),
    consentAt: s(raw.consentAt),
    createdAt: s(raw.createdAt),
  };
}

// ---------- toast (same behaviour as the gallery page) ----------
let toastTimer;
function toast(text, kind = "success") {
  const el = $("toast");
  clearTimeout(toastTimer);
  el.textContent = "";
  el.className = "toast is-" + kind;
  el.hidden = false;
  requestAnimationFrame(() => {
    el.textContent = text; // set after un-hiding so screen readers announce it
  });
  toastTimer = setTimeout(() => {
    el.hidden = true;
  }, kind === "error" ? 6000 : 3500);
}
$("toast").addEventListener("click", () => {
  $("toast").hidden = true;
});

// ---------- talking to the server ----------
async function call(method, { query = "", body } = {}, retry = true) {
  const token = await state.user.getIdToken(!retry);
  const res = await fetch("/api/enquiries" + query, {
    method,
    headers: { Authorization: "Bearer " + token, ...(body ? { "Content-Type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    cache: "no-store",
  });
  const raw = await res.text().catch(() => "");
  let data = null;
  try {
    data = JSON.parse(raw);
  } catch {
    /* not JSON: handled below */
  }
  if (res.status === 401 && retry) return call(method, { query, body }, false); // one retry with a fresh sign-in token
  return { res, data, raw };
}

function why(res, data, raw) {
  const code = data && data.code;
  if (code === "not_configured" || res.status === 501) return "The server isn't connected to Firebase yet. Add the Firebase service account setting in Vercel (see AI_SETUP.md), then redeploy.";
  if (res.status === 401) return "Your session expired. Refresh the page and sign in again.";
  if (res.status === 403) return "This account isn't in the Firestore admins collection yet.";
  if (res.status === 404 && code === "not_found") return "That enquiry no longer exists. Refresh the list.";
  if (res.status === 404) return "The enquiries service wasn't found. Confirm api/enquiries.js is deployed.";
  if (res.status === 429) return "Too many requests. Wait a moment and try again.";
  if (code === "store_denied") return "The server isn't allowed to use the enquiry database yet. Check the service account's Firestore access.";
  if (code === "store_unavailable" || res.status === 503) return "The database is unavailable for a moment. Try again shortly.";
  if (/FUNCTION_INVOCATION_FAILED/i.test(raw || "")) return "The enquiries server crashed. Redeploy the latest api/enquiries.js.";
  return (data && typeof data.error === "string" && data.error) || "Couldn't reach the enquiries service (HTTP " + res.status + ").";
}

function setLive(kind, text) {
  const pill = $("live-pill");
  pill.dataset.state = kind;
  pill.querySelector("b").textContent = text;
}
function note(text, kind) {
  const el = $("enq-note");
  el.hidden = !text;
  el.className = "dash-note " + (kind || "");
  el.textContent = text || "";
}

async function load({ more = false } = {}) {
  if (state.loading || !state.user) return;
  state.loading = true;
  $("refresh-btn").classList.add("busy");
  $("more-btn").disabled = true;
  setLive("loading", "Loading");
  try {
    const query = "?limit=" + PAGE + (more && state.next ? "&before=" + encodeURIComponent(state.next) : "");
    const { res, data, raw } = await call("GET", { query });
    if (res.ok && data && data.ok === true && Array.isArray(data.enquiries)) {
      const incoming = data.enquiries.map(clean).filter(Boolean);
      if (more) {
        const seen = new Set(state.items.map((i) => i.id));
        state.items.push(...incoming.filter((i) => !seen.has(i.id)));
      } else {
        state.items = incoming;
      }
      state.next = typeof data.nextBefore === "string" && data.nextBefore ? data.nextBefore : null;
      state.lastLoad = Date.now();
      note("");
      setLive("live", "Connected");
      $("updated").textContent = "Updated " + new Date().toLocaleTimeString("en-NG", { hour: "numeric", minute: "2-digit" });
    } else {
      console.error("Enquiries load failed:", res.status, data || raw);
      setLive(res.status === 501 ? "setup" : "error", res.status === 501 ? "Not connected" : "Error");
      note(why(res, data, raw), res.status === 501 ? "warn" : "error");
    }
  } catch (error) {
    console.error("Enquiries load failed:", error);
    setLive("error", "Offline");
    note("Network problem. Check your connection, then tap refresh.", "error");
  }
  state.loaded = true;
  state.loading = false;
  $("refresh-btn").classList.remove("busy");
  $("more-btn").disabled = false;
  render();
}

// -> { ok, enquiry?, gone?, message? }
async function send(method, body) {
  try {
    const { res, data, raw } = await call(method, { body });
    if (res.ok && data && data.ok === true) return { ok: true, enquiry: clean(data.enquiry) };
    if (res.status === 404 && data && data.code === "not_found") return { ok: false, gone: true, message: why(res, data, raw) };
    console.error("Enquiry change failed:", res.status, data || raw);
    return { ok: false, message: why(res, data, raw) };
  } catch (error) {
    console.error("Enquiry change failed:", error);
    return { ok: false, message: "Network problem. Check your connection and try again." };
  }
}

// ---------- filtering ----------
function matches(item) {
  if (state.status !== "all" && item.status !== state.status) return false;
  if (state.urgent && !(item.urgent && OPEN_STATUSES.includes(item.status))) return false;
  if (state.service !== "all" && item.service !== state.service) return false;
  if (state.q) {
    const hay = [item.name, item.phone, item.email, item.location, item.serviceLabel, item.message, item.notes, STATUS_LABEL[item.status]].join(" ").toLowerCase();
    if (hay.includes(state.q)) return true;
    // Phone numbers: ignore spaces and dashes, and also accept the way Nigerians write them. A number is stored with its
    // country code (+234 803 456 7890) but is searched the way it is dialled or copied from a call log (0803 456 7890).
    const digits = state.q.replace(/\D/g, "");
    if (digits.length < 3) return false;
    const phone = item.phone.replace(/\D/g, "");
    return phone.includes(digits) || (digits.startsWith("0") && phone.includes("234" + digits.slice(1)));
  }
  return true;
}
const find = (id) => state.items.find((i) => i.id === id);

// ---------- drawing ----------
function renderStats() {
  const items = state.items;
  const count = (fn) => items.filter(fn).length;
  const tiles = [
    ["is-new", count((i) => i.status === "new"), "New"],
    ["is-hot", count((i) => i.urgent && OPEN_STATUSES.includes(i.status)), "Urgent and open"],
    ["is-prog", count((i) => i.status === "in_progress"), "In progress"],
    ["", items.length + (state.next ? "+" : ""), state.next ? "Loaded so far" : "Total"],
  ];
  $("enq-stats").replaceChildren(...tiles.map(([cls, value, label]) => h("div", { class: "enq-stat " + cls }, [h("b", { text: String(value) }), h("span", { text: label })])));
}

function renderChips() {
  const all = [["all", "All"], ...STATUSES];
  const wrap = $("status-chips");
  wrap.replaceChildren(
    ...all.map(([value, label]) => {
      const n = value === "all" ? state.items.length : state.items.filter((i) => i.status === value).length;
      return h("button", { type: "button", "data-status": value, "aria-pressed": String(state.status === value) }, [label, " ", h("em", { text: String(n) })]);
    })
  );
}

function renderServiceOptions() {
  const select = $("service-filter");
  const seen = new Map();
  for (const item of state.items) if (item.service && !seen.has(item.service)) seen.set(item.service, item.serviceLabel || item.service);
  const options = [["all", "All services"], ...[...seen.entries()].sort((a, b) => a[1].localeCompare(b[1]))];
  if (state.service !== "all" && !seen.has(state.service)) state.service = "all";
  select.replaceChildren(...options.map(([value, label]) => h("option", { value, text: label })));
  select.value = state.service;
}

function emptyBox(title, text) {
  return h("div", { class: "enq-empty" }, [h("b", { text: title }), h("p", { text })]);
}

function badge(kind, text) {
  return h("span", { class: "enq-badge " + kind, text });
}

function renderCard(item) {
  const card = h("article", {
    class: "enq-card",
    "data-id": item.id,
    "data-status": item.status,
    "data-urgent": item.urgent ? "1" : "0",
    "aria-label": "Enquiry from " + (item.name || "a customer"),
  });

  // header
  const t = parseTime(item.createdAt);
  const rel = t ? ago(t) : "";
  const exact = t ? absolute(t) : "";
  const when = rel && rel !== exact ? rel + " · " + exact : exact; // older than a week: ago() already gives the date
  card.append(
    h("div", { class: "enq-card-h" }, [
      h("div", { class: "enq-who" }, [h("h3", { text: item.name || "(no name)" }), h("p", { class: "enq-when", text: when })]),
      h("div", { class: "enq-badges" }, [item.urgent ? badge("urgent", "Urgent") : null, badge("status", STATUS_LABEL[item.status]), badge("", SOURCE_LABEL[item.source])]),
    ])
  );

  // details
  const kv = (label, value, wide) => h("div", { class: wide ? "wide" : "" }, [h("dt", { text: label }), h("dd", null, [value])]);
  const tel = telLink(item.phone);
  const mail = mailLink(item);
  card.append(
    h("dl", { class: "enq-kv" }, [
      kv("Service", item.serviceLabel || "Not chosen"),
      kv("Where", item.location || "Not given"),
      kv("Phone", tel ? h("a", { href: tel, text: prettyPhone(item.phone) }) : item.phone || "Not given"),
      kv("Prefers", METHOD_LABEL[item.contactMethod]),
      kv("Email", mail ? h("a", { href: mail, text: item.email }) : item.email || "Not given", true),
    ])
  );

  // the customer's own words
  const long = item.message.length > 240 || (item.message.match(/\n/g) || []).length >= 4;
  const open = state.expanded.has(item.id);
  const msg = h("p", { class: "enq-msg" + (long && !open ? " is-clamped" : ""), text: item.message || "(no message)" });
  card.append(msg);
  if (long) {
    const toggle = h("button", { type: "button", class: "enq-linkbtn", text: open ? "Show less" : "Show more" });
    toggle.addEventListener("click", () => {
      if (state.expanded.has(item.id)) state.expanded.delete(item.id);
      else state.expanded.add(item.id);
      repaintCard(item.id, toggle);
    });
    card.append(toggle);
  }

  // contact buttons, the customer's preferred way first
  const wa = whatsappLink(item);
  const buttons = [];
  const link = (key, href, icon, label, extra) =>
    h("a", { class: "enq-btn" + (key === "whatsapp" ? " wa" : ""), href, "aria-label": label + " " + (item.name || "customer"), ...(extra || {}) }, [ico(icon), label]);
  if (tel) buttons.push(["call", link("call", tel, "phone", "Call")]);
  if (wa) buttons.push(["whatsapp", link("whatsapp", wa, "message-circle", "WhatsApp", { target: "_blank", rel: "noopener noreferrer" })]);
  if (mail) buttons.push(["email", link("email", mail, "mail", "Email")]);
  const lead = buttons.find(([key]) => key === item.contactMethod) || buttons[0];
  if (lead) lead[1].classList.add("primary");
  if (buttons.length) card.append(h("div", { class: "enq-contact" }, buttons.map(([, node]) => node)));
  if (tel && !wa) card.append(h("p", { class: "enq-hint", text: "This number has no country code, so WhatsApp can't be opened from here." }));

  // status
  const select = h("select", { class: "enq-status", id: "st-" + item.id, "aria-label": "Status for " + (item.name || "this enquiry") });
  for (const [value, label] of STATUSES) {
    const option = h("option", { value, text: label });
    if (value === item.status) option.selected = true;
    select.append(option);
  }
  select.addEventListener("change", () => changeStatus(item.id, select));
  card.append(h("div", { class: "enq-controls" }, [h("label", { for: select.id, text: "Status" }), select]));

  // private notes
  const draft = state.drafts.has(item.id) ? state.drafts.get(item.id) : item.notes;
  const dirty = draft !== item.notes;
  const details = h("details", { class: "enq-notes", ...(state.openNotes.has(item.id) || dirty ? { open: true } : {}) });
  details.append(
    h("summary", null, [h("span", { text: "Private notes" }), h("small", { text: dirty ? "Not saved yet" : item.notes ? "Saved" : "Only you can see these" })])
  );
  const area = h("textarea", { class: "enq-note", maxlength: String(NOTE_MAX), rows: "3", "aria-label": "Private notes about " + (item.name || "this enquiry"), placeholder: "For example: called at 4pm, will visit Thursday" });
  area.value = draft;
  const save = h("button", { type: "button", class: "enq-btn", text: "Save note", ...(dirty ? {} : { disabled: true }) });
  area.addEventListener("input", () => {
    const current = find(item.id);
    state.drafts.set(item.id, area.value);
    save.disabled = !current || area.value === current.notes;
    details.querySelector("summary small").textContent = save.disabled ? (current && current.notes ? "Saved" : "Only you can see these") : "Not saved yet";
  });
  save.addEventListener("click", () => saveNote(item.id, area, save));
  details.addEventListener("toggle", () => {
    if (details.open) state.openNotes.add(item.id);
    else state.openNotes.delete(item.id);
  });
  details.append(h("div", { class: "enq-notes-body" }, [area, save]));
  card.append(details);

  // footer: consent record + delete
  const consentTime = parseTime(item.consentAt);
  const consent = item.consent
    ? "Agreed to be contacted" + (consentTime ? " on " + absolute(consentTime) : "") + (item.consentVersion ? " (wording " + item.consentVersion + ")" : "") + "."
    : "No consent recorded.";
  const del = h("button", { type: "button", class: "enq-btn danger", text: state.confirmId === item.id ? "Tap again to delete" : "Delete" });
  if (state.confirmId === item.id) del.classList.add("armed");
  del.addEventListener("click", () => removeEnquiry(item.id, del));
  card.append(h("div", { class: "enq-foot" }, [h("small", { text: consent }), del]));

  return card;
}

function render() {
  const list = $("enq-list");
  list.setAttribute("aria-busy", "false");
  const shown = state.items.filter(matches);
  if (!state.loaded) {
    list.replaceChildren(h("p", { class: "empty", text: "Loading…" }));
  } else if (!state.items.length) {
    list.replaceChildren(
      emptyBox(
        state.next === null && $("live-pill").dataset.state === "live" ? "No enquiries yet" : "Nothing to show",
        $("live-pill").dataset.state === "live"
          ? "When a visitor taps “Send my details” on the website and agrees to be contacted, their enquiry appears here."
          : "The list couldn't be loaded. Check the message above, then tap refresh."
      )
    );
  } else if (!shown.length) {
    list.replaceChildren(emptyBox("No enquiries match", "Try a different search or clear the filters."));
  } else {
    list.replaceChildren(...shown.map(renderCard));
  }
  $("more-btn").hidden = !state.next;
  $("enq-count").textContent = !state.items.length
    ? ""
    : "Showing " + shown.length + " of " + state.items.length + " loaded" + (state.next ? ". Older enquiries are available." : ".");
  renderStats();
  renderChips();
  renderServiceOptions();
  $("urgent-toggle").setAttribute("aria-pressed", String(state.urgent));
  icons();
}

// Redraw one card in place (keeps your place in the list); falls back to a full redraw if it should disappear.
function repaintCard(id, focusFrom) {
  const item = find(id);
  const old = document.querySelector('.enq-card[data-id="' + id + '"]');
  if (!item || !old || !matches(item)) {
    render();
    return;
  }
  const hadFocus = old.contains(document.activeElement) || (focusFrom && old.contains(focusFrom));
  const fresh = renderCard(item);
  old.replaceWith(fresh);
  if (hadFocus) {
    const target = focusFrom && focusFrom.classList.contains("enq-linkbtn") ? fresh.querySelector(".enq-linkbtn") : fresh.querySelector(".enq-status");
    if (target) target.focus({ preventScroll: true });
  }
  renderStats();
  renderChips();
  renderServiceOptions();
  icons();
}

// ---------- actions ----------
async function changeStatus(id, select) {
  const item = find(id);
  if (!item) return;
  const previous = item.status;
  const next = select.value;
  if (next === previous) return;
  select.disabled = true;
  const out = await send("PATCH", { id, status: next });
  if (out.ok) {
    Object.assign(item, out.enquiry ? { status: out.enquiry.status, notes: out.enquiry.notes } : { status: next });
    toast("Marked as " + STATUS_LABEL[item.status] + ".");
    repaintCard(id, select);
  } else {
    select.value = previous;
    select.disabled = false;
    toast(out.message, "error");
    if (out.gone) dropItem(id);
  }
}

async function saveNote(id, area, button) {
  const item = find(id);
  if (!item) return;
  button.disabled = true;
  button.textContent = "Saving…";
  const text = area.value;
  const out = await send("PATCH", { id, notes: text });
  if (out.ok) {
    item.notes = out.enquiry ? out.enquiry.notes : text;
    if (area.value === text) state.drafts.delete(id);
    else state.drafts.set(id, area.value); // typed more while it was saving: that part is still unsaved
    toast("Note saved.");
    repaintCard(id, area);
  } else {
    button.disabled = false;
    button.textContent = "Save note";
    toast(out.message, "error");
    if (out.gone) dropItem(id);
  }
}

function dropItem(id) {
  state.items = state.items.filter((i) => i.id !== id);
  state.drafts.delete(id);
  state.openNotes.delete(id);
  state.expanded.delete(id);
  render();
}

// Deleting is two taps: the first arms the button for four seconds, the second deletes.
async function removeEnquiry(id, button) {
  if (state.confirmId !== id) {
    document.querySelectorAll(".enq-btn.danger.armed").forEach((other) => {
      other.classList.remove("armed"); // only one Delete button is ever "armed"
      other.textContent = "Delete";
    });
    state.confirmId = id;
    button.classList.add("armed");
    button.textContent = "Tap again to delete";
    clearTimeout(state.confirmTimer);
    state.confirmTimer = setTimeout(() => {
      if (state.confirmId === id) {
        state.confirmId = null;
        button.classList.remove("armed");
        button.textContent = "Delete";
      }
    }, 4000);
    return;
  }
  clearTimeout(state.confirmTimer);
  state.confirmId = null;
  button.disabled = true;
  button.textContent = "Deleting…";
  const out = await send("DELETE", { id });
  if (out.ok || out.gone) {
    dropItem(id);
    toast(out.ok ? "Enquiry deleted." : "That enquiry was already gone.");
  } else {
    button.disabled = false;
    button.classList.remove("armed");
    button.textContent = "Delete";
    toast(out.message, "error");
  }
}

// ---------- page wiring ----------
icons();
$("theme-btn").addEventListener("click", () => {
  const next = document.documentElement.dataset.theme === "light" ? "dark" : "light";
  document.documentElement.dataset.theme = next;
  try {
    localStorage.setItem("nd-admin-theme", next);
  } catch {
    /* the theme just won't be remembered */
  }
});
$("enq-search").addEventListener("input", (event) => {
  state.q = event.target.value.trim().toLowerCase();
  render();
});
$("status-chips").addEventListener("click", (event) => {
  const chip = event.target.closest("button[data-status]");
  if (!chip) return;
  state.status = chip.dataset.status;
  render();
  const again = $("status-chips").querySelector('button[data-status="' + state.status + '"]');
  if (again) again.focus({ preventScroll: true });
});
$("urgent-toggle").addEventListener("click", () => {
  state.urgent = !state.urgent;
  render();
  $("urgent-toggle").focus({ preventScroll: true });
});
$("service-filter").addEventListener("change", (event) => {
  state.service = event.target.value;
  render();
});
$("more-btn").addEventListener("click", () => load({ more: true }));
document.addEventListener("visibilitychange", () => {
  // Coming back to the page after a while: fetch the newest enquiries (never while you are mid-way through a note).
  if (!document.hidden && state.loaded && Date.now() - state.lastLoad > 120000 && state.drafts.size === 0) load();
});

requireAuth((user) => {
  state.user = user;
  $("admin-email").textContent = user.email || "";
  $("refresh-btn").addEventListener("click", () => load());
  render();
  load();
});
