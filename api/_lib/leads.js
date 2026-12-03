// api/_lib/leads.js
//
// Customer enquiries ("leads"): what a valid one looks like, and what the admin page is allowed to change on one.
// Pure functions (no network), shared by api/lead.js (the visitor submits) and api/enquiries.js (the admin reads and updates).
//
// Privacy by design:
//   - Contact details only ever travel through the lead endpoint, which is a separate request from the AI conversation.
//     The AI provider never receives them (see api/chat.js and api/_lib/safety.js).
//   - Nothing is stored without an explicit consent tick (consent must be exactly `true`), and the wording version the visitor
//     saw is stored with the enquiry, together with the server's own timestamp of when consent was given.
//   - Only the fields listed here are ever stored. Unknown fields sent by a browser are ignored.

"use strict";

const crypto = require("crypto");
const { SERVICE_IDS, serviceLabel } = require("./knowledge");
const safety = require("./safety");

// The wording the visitor agrees to. If you change this text, change CONSENT_VERSION too: the widget shows the text it is
// given by the server, and the server refuses a submission that names an older version (the visitor is asked to reload).
const CONSENT_VERSION = "2026-11-29";
const CONSENT_TEXT =
  "I agree that N.D. Flow Plumbing Co. may store the details I'm sending and use them to contact me about this enquiry.";

const STATUSES = Object.freeze(["new", "contacted", "in_progress", "resolved", "spam"]);
const CONTACT_METHODS = Object.freeze(["whatsapp", "call", "email"]);
const SOURCES = Object.freeze(["chat", "form"]);
const SERVICE_CHOICES = new Set([...SERVICE_IDS, "other"]);

const LIMITS = Object.freeze({
  maxBodyBytes: 8 * 1024,
  name: [2, 80],
  location: [2, 100],
  message: [5, 1000],
  email: 120,
  notes: 2000,
});

const SUBMISSION_ID_RE = /^[A-Za-z0-9_-]{16,64}$/;
const ENQUIRY_ID_RE = /^enq_[a-f0-9]{28}$/;
const EMAIL_RE = /^[^\s@<>"'`]+@[^\s@<>"'`]+\.[^\s@<>"'`]{2,}$/;
const PAGE_RE = /^\/[A-Za-z0-9._\-\/]{0,99}$/;

// A visitor's submission id picks a document id that cannot be guessed or chosen: hash it. The same id always maps to the
// same document, so a repeated tap (or a retry on a flaky mobile network) can never create a second enquiry.
function enquiryId(submissionId) {
  return "enq_" + crypto.createHash("sha256").update(String(submissionId)).digest("hex").slice(0, 28);
}

// "0803 456 7890" -> "+2348034567890". Other numbers keep their digits (and a "+" if they were typed with one).
// null when it isn't plausibly a phone number.
function normalizePhone(raw) {
  const text = safety.sanitizeText(typeof raw === "string" ? raw : "", 40);
  if (!text || !/^[+\d\s().\-]+$/.test(text)) return null;
  let digits = text.replace(/\D/g, "");
  if (digits.length < 7 || digits.length > 16) return null;
  if (text.startsWith("+")) {
    if (/^2340\d{10}$/.test(digits)) digits = "234" + digits.slice(4); // "+234 (0)803..." keeps its trunk zero by mistake
    return digits.length >= 7 && digits.length <= 15 ? "+" + digits : null;
  }
  if (digits.startsWith("00")) {
    digits = digits.slice(2);
    return digits.length >= 7 && digits.length <= 15 ? "+" + digits : null;
  }
  if (/^0\d{10}$/.test(digits)) return "+234" + digits.slice(1); // Nigerian number written the local way
  if (/^234\d{10}$/.test(digits)) return "+" + digits;
  return digits.length <= 15 ? digits : null;
}

function between(text, [min, max]) {
  return text.length >= min && text.length <= max;
}

// -> { ok: true, value, urgent } | { ok: false, errors: { field: "message" } } | { ok: true, honeypot: true }
// `value` is exactly what gets stored (apart from server timestamps).
function validateLead(body) {
  // Hidden "company website" box that humans never see and bots fill in: pretend it worked, store nothing.
  if (typeof body.company === "string" && body.company.trim() !== "") return { ok: true, honeypot: true };

  const errors = {};

  const name = safety.sanitizeText(typeof body.name === "string" ? body.name : "", LIMITS.name[1] + 1).replace(/[<>]/g, "");
  if (!between(name, LIMITS.name) || !/\p{L}/u.test(name)) errors.name = "Please enter your name.";

  const phone = normalizePhone(body.phone);
  if (!phone) errors.phone = "Please enter a phone number we can reach you on.";

  let email = "";
  if (body.email !== undefined && body.email !== null && String(body.email).trim() !== "") {
    email = safety.sanitizeText(typeof body.email === "string" ? body.email : "", LIMITS.email + 1).toLowerCase();
    if (email.length > LIMITS.email || !EMAIL_RE.test(email)) errors.email = "That email address doesn't look right.";
  }

  const location = safety.sanitizeText(typeof body.location === "string" ? body.location : "", LIMITS.location[1] + 1).replace(/[<>]/g, "");
  if (!between(location, LIMITS.location)) errors.location = "Please tell us where the job is (city or area).";

  const service = typeof body.service === "string" && SERVICE_CHOICES.has(body.service) ? body.service : null;
  if (!service) errors.service = "Please choose a service.";

  const message = safety.sanitizeText(typeof body.message === "string" ? body.message : "", LIMITS.message[1] + 1).replace(/[<>]/g, "");
  if (!between(message, LIMITS.message)) errors.message = "Please describe what you need (a few words is enough).";

  let contactMethod = "whatsapp";
  if (body.contactMethod !== undefined && body.contactMethod !== null && body.contactMethod !== "") {
    if (CONTACT_METHODS.includes(body.contactMethod)) contactMethod = body.contactMethod;
    else errors.contactMethod = "Please choose how you'd like us to contact you.";
  }
  if (contactMethod === "email" && !email && !errors.email) errors.email = "Please enter your email so we can reply by email.";

  const source = SOURCES.includes(body.source) ? body.source : "chat";

  if (typeof body.submissionId !== "string" || !SUBMISSION_ID_RE.test(body.submissionId)) {
    errors.submissionId = "Something went wrong with the form. Please reload the page and try again.";
  }

  // Consent has to be a real, explicit yes, to the wording that is currently live.
  if (body.consent !== true) errors.consent = "Please tick the box to agree before sending.";
  else if (body.consentVersion !== CONSENT_VERSION) errors.consentVersion = "Our consent wording has been updated. Please reload the page and try again.";

  if (Object.keys(errors).length) return { ok: false, errors };

  const page = typeof body.page === "string" && PAGE_RE.test(body.page) ? body.page : "";
  const urgency = safety.detectUrgency(`${message} ${location}`).level;
  const urgent = body.urgent === true || service === "emergency" || urgency === "urgent" || urgency === "danger";

  return {
    ok: true,
    submissionId: body.submissionId,
    value: {
      name,
      phone,
      email,
      location,
      service,
      serviceLabel: serviceLabel(service),
      message,
      contactMethod,
      urgent,
      source,
      page,
      status: "new",
      notes: "",
      consent: true,
      consentVersion: CONSENT_VERSION,
    },
  };
}

// What the admin may change on an existing enquiry: its status and the owner's private notes. Nothing else.
function validatePatch(body) {
  const errors = {};
  const id = typeof body.id === "string" && ENQUIRY_ID_RE.test(body.id) ? body.id : null;
  if (!id) errors.id = "Unknown enquiry.";
  const patch = {};
  if (Object.prototype.hasOwnProperty.call(body, "status")) {
    if (STATUSES.includes(body.status)) patch.status = body.status;
    else errors.status = "Unknown status.";
  }
  if (Object.prototype.hasOwnProperty.call(body, "notes")) {
    if (typeof body.notes === "string") patch.notes = safety.sanitizeText(body.notes, LIMITS.notes);
    else errors.notes = "Notes must be text.";
  }
  if (!Object.keys(patch).length && !errors.status && !errors.notes) errors.patch = "Nothing to change.";
  if (Object.keys(errors).length) return { ok: false, errors };
  return { ok: true, id, patch };
}

const str = (v) => (typeof v === "string" ? v : "");

// A stored document -> the shape the admin page receives. Field by field, so whatever else might sit in the document is
// never passed along.
function publicEnquiry(doc) {
  const f = doc.fields || {};
  return {
    id: doc.id,
    name: str(f.name),
    phone: str(f.phone),
    email: str(f.email),
    location: str(f.location),
    service: str(f.service),
    serviceLabel: str(f.serviceLabel) || serviceLabel(str(f.service)),
    message: str(f.message),
    contactMethod: CONTACT_METHODS.includes(f.contactMethod) ? f.contactMethod : "whatsapp",
    urgent: f.urgent === true,
    source: SOURCES.includes(f.source) ? f.source : "chat",
    page: str(f.page),
    status: STATUSES.includes(f.status) ? f.status : "new",
    notes: str(f.notes),
    consent: f.consent === true,
    consentVersion: str(f.consentVersion),
    consentAt: str(f.consentAt),
    createdAt: str(f.createdAt) || str(doc.createTime),
    updatedAt: str(f.updatedAt) || str(doc.updateTime),
  };
}

module.exports = {
  CONSENT_VERSION,
  CONSENT_TEXT,
  STATUSES,
  CONTACT_METHODS,
  LIMITS,
  ENQUIRY_ID_RE,
  enquiryId,
  normalizePhone,
  validateLead,
  validatePatch,
  publicEnquiry,
};
