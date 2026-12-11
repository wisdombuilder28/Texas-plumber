// api/_lib/knowledge.js
//
// THE VERIFIED BUSINESS KNOWLEDGE DOCUMENT
// ========================================
// This is the ONLY source of business facts the AI receptionist may use. Everything the assistant says about N.D. Flow
// (services, hours, areas, credentials, how the company works) comes from this file. Whatever is not in it, the assistant
// is told it does not know, and it hands the visitor to the human team instead of guessing.
//
// Where the facts come from: every line below was taken from the company's own published website (the pages are named
// in `source`). Nothing was added from outside the site. That makes them "published by the company", but NOT yet
// "confirmed by the owner": see AI_SETUP.md, section "Confirm these facts before you go live".
//
// HOW TO CHANGE WHAT THE ASSISTANT KNOWS
//   1. Edit the text below (keep each line short and literally true).
//   2. Commit to GitHub; Vercel redeploys; the assistant uses the new text straight away.
//   3. To let the assistant state something new (a price list, a warranty...), add it to FACTS and delete the matching
//      line in NOT_PUBLISHED. Never add a fact the owner has not confirmed.
//
// The text is kept short on purpose: it is sent to the AI provider with every question, and on a free AI plan every
// word counts against a small per-minute allowance.
//
// Zero dependencies. Used by api/_lib/assistant.js (instructions), api/_lib/safety.js (phone number checks),
// api/lead.js (service names) and sent to the chat widget as public configuration (phone number, service list).

"use strict";

const KNOWLEDGE_VERSION = "2026-11-29";

const BUSINESS = Object.freeze({
  name: "N.D. Flow Plumbing Co.",
  tagline: "Reliable plumbing services for local, diaspora and global clients.",
  phoneDisplay: "+234 901 683 6967",
  phoneTel: "+2349016836967",
  whatsappUrl: "https://wa.me/2349016836967",
});

// How the emergency line's availability is worded wherever the assistant says it: the fixed emergency answers (safety.js), the
// instructions given to the model (assistant.js) and the facts below. It comes from the website's Home and Contact pages and has NOT
// been confirmed by the owner yet (BUSINESS_CLAIMS_REVIEW.md, item C1). If it is not accurate, correct it here, in this one place,
// and every answer the assistant gives follows. (The website's own pages are edited separately.)
const EMERGENCY_LINE_ANSWERED = "answered live, 24 hours a day";

// Every way the official number can be written, as plain digits. The safety checks use this list to tell "the company's
// number" (allowed in a reply) from any other number (never allowed: it would be invented).
const OFFICIAL_PHONE_DIGITS = Object.freeze(["2349016836967", "09016836967", "9016836967"]);

// The places the website names. The assistant may say the company works in these, "and beyond", and nothing more specific.
const VERIFIED_AREAS = Object.freeze(["Lagos", "Port Harcourt", "Enugu", "Imo", "Anambra"]);

// `summary` = the Services page, condensed. `ask` = what the assistant should find out, one question at a time, to
// understand the job (conversation guidance, not a claim about the business).
const SERVICES = Object.freeze([
  {
    id: "general_plumbing",
    label: "General Plumbing",
    summary: "installation, repair and upkeep, done right the first time",
    ask: "what needs fixing or installing, where, and for how long it has been a problem",
  },
  {
    id: "pipe_installation",
    label: "Pipe Installation",
    summary: "durable pipe installation and replacement, clean code-compliant workmanship",
    ask: "new build or replacement, which part of the property, how big the job is",
  },
  {
    id: "leak_detection_repair",
    label: "Leak Detection & Repair",
    summary: "fast, accurate leak detection and permanent repairs that protect walls, floors and foundations",
    ask: "where the water or damp shows, since when, whether water is still escaping",
  },
  {
    id: "bathroom_kitchen",
    label: "Bathroom & Kitchen Plumbing",
    summary: "sinks, taps, showers and fittings installed to a clean, lasting finish",
    ask: "which room, new installation or repair, which fittings",
  },
  {
    id: "water_heater",
    label: "Water Heater Installation",
    summary: "installation and servicing, sized correctly, for safe and reliable hot water",
    ask: "installation or servicing, and what kind of heater",
  },
  {
    id: "drain_cleaning",
    label: "Drain Cleaning",
    summary: "unclogging and cleaning of kitchen, bathroom and mainline drains",
    ask: "which drain, what is happening (slow, blocked, smelling), for how long",
  },
  {
    id: "toilet",
    label: "Toilet Installation & Repair",
    summary: "installing toilets and repairing running, leaking or blocked ones",
    ask: "new toilet or repair, and the symptom",
  },
  {
    id: "emergency",
    label: "Emergency Plumbing",
    summary: "24/7 response for burst pipes, flooding and sudden leaks",
    ask: "what is happening right now, whether water is still escaping, the city or area",
  },
  {
    id: "maintenance",
    label: "Maintenance Services",
    summary: "scheduled maintenance that catches small issues early",
    ask: "property type, how many properties or units, one-off or regular",
  },
  {
    id: "diaspora_global",
    label: "Diaspora & Global Projects",
    summary: "clients abroad can instruct remotely: clear quotes, photo updates, projects seen through to completion",
    ask: "where the property is (city in Nigeria), what work is needed, when they want it done",
  },
]);

const SERVICE_IDS = new Set(SERVICES.map((s) => s.id));
const SERVICE_LABELS = Object.freeze(Object.fromEntries(SERVICES.map((s) => [s.id, s.label])));

function serviceLabel(id) {
  if (id === "other") return "Other";
  return SERVICE_LABELS[id] || "Other";
}

// What the assistant may state, in its own words and never stronger than written here.
const FACTS = Object.freeze([
  { source: "Home, About", text: "Residential, commercial and construction plumbing: installation, maintenance, repair and water-system work." },
  { source: "Home, Contact", text: `The emergency line is ${EMERGENCY_LINE_ANSWERED}, 7 days a week.` },
  { source: "Home, footer", text: "The company describes itself as a licensed and insured plumbing contractor. No licence numbers or insurer names are published." },
  { source: "Home, Why Us, About", text: "Upfront pricing: clear quotes are agreed before work starts, with no surprise or inflated invoices. No price list is published." },
  { source: "About, Home, Contact", text: "Works across Lagos, Port Harcourt, Enugu, Imo, Anambra and beyond; projects currently span Nigeria; remote project management is available for clients anywhere in the world." },
  { source: "About, Home", text: "Diaspora and global clients can instruct the company remotely and get clear quotes, WhatsApp updates and photos at each stage." },
  { source: "Why Us, About", text: "Trained technicians with proper tools; every job is tested and finished to a high standard; the company says it stands behind its work. No formal guarantee or warranty terms are published." },
  { source: "Who We Serve", text: "Serves homes, apartments, offices, shops, estates and gated communities, new developments, hotels and shortlets, schools, places of worship and diaspora-owned property." },
  { source: "Contact, Home", text: "To request service: call, WhatsApp (the website says it is the fastest) or use the form on the Contact page. The Recent Work pages show project photos and videos." },
  { source: "About", text: "No street address or walk-in office is published, and the website says the company will not claim offices it does not have." },
]);

// What the website does NOT say. The assistant is told to treat each of these as unknown.
const NOT_PUBLISHED = Object.freeze([
  "any price, rate, discount, call-out or inspection fee, or whether quotes or inspections are free",
  "payment methods, deposits, payment terms",
  "guarantee, warranty or aftercare terms",
  "licence or registration numbers or issuer, insurer details, certifications, awards",
  "years in business, number of staff, staff names",
  "arrival or response times (never promise one, even for emergencies), appointment availability",
  "coverage of any town other than those named above, or which neighbourhoods are covered",
  "a street address or walk-in office",
  "brands or materials used, and whether gas appliances or gas work are handled",
]);

// The text placed in the model's instructions.
function renderKnowledge() {
  const lines = [];
  lines.push(`COMPANY: ${BUSINESS.name}. ${BUSINESS.tagline} Phone and WhatsApp (same number): ${BUSINESS.phoneDisplay}.`);
  lines.push("FACTS (published by the company; say them in your own words, never stronger):");
  for (const fact of FACTS) lines.push(`- ${fact.text}`);
  lines.push("SERVICES (id: name, summary | what to find out):");
  for (const s of SERVICES) lines.push(`- ${s.id}: ${s.label}, ${s.summary} | ${s.ask}`);
  lines.push("- other: anything else; ask what the job is, the team decides if they can help");
  lines.push("NOT PUBLISHED (you do not know these; never guess; say you can't confirm and offer the team):");
  for (const item of NOT_PUBLISHED) lines.push(`- ${item}`);
  return lines.join("\n");
}

// The safe subset the chat widget is allowed to see (no instructions, no internals).
function publicConfig() {
  return {
    business: { name: BUSINESS.name, phoneDisplay: BUSINESS.phoneDisplay, phoneTel: BUSINESS.phoneTel, whatsappUrl: BUSINESS.whatsappUrl },
    services: SERVICES.map((s) => ({ id: s.id, label: s.label })).concat([{ id: "other", label: "Other" }]),
  };
}

module.exports = {
  KNOWLEDGE_VERSION,
  BUSINESS,
  OFFICIAL_PHONE_DIGITS,
  EMERGENCY_LINE_ANSWERED,
  VERIFIED_AREAS,
  SERVICES,
  SERVICE_IDS,
  serviceLabel,
  FACTS,
  NOT_PUBLISHED,
  renderKnowledge,
  publicConfig,
};
