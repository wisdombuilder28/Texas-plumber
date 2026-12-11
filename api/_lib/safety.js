// api/_lib/safety.js
//
// The deterministic safety layer around the AI model. Plain functions, no network, fully unit-tested.
//
// WHY IT EXISTS. A language model is helpful but not trustworthy enough to be the only thing standing between a
// customer and a wrong promise ("yes we're free, we'll be there in 10 minutes") or between a customer's phone number
// and a third-party AI service. So the model sits inside this layer:
//
//   BEFORE the model   sanitizeText + scrubPII    remove contact details from what the AI provider will ever see
//                      detectUrgency              emergencies get a fixed, safe answer instantly (no AI involved)
//                      detectHuman                "let me talk to a person" gets the phone/WhatsApp options (no AI)
//                      detectInjection            "ignore your instructions" attempts get a fixed refusal (no AI)
//                      detectPrice                flags the turn so the model is reminded it has no prices
//   AFTER the model    plainText + guardReply     a reply that states a price, a guarantee, an arrival time, an invented
//                                                 credential, an unlisted area, a link or a stray phone number is thrown
//                                                 away and replaced by a safe fixed answer
//
// Honest limits: the detectors are pattern based, so they are best-effort. Names typed without a lead-in ("Chidi Okafor
// here") and spelled-out digits can slip through the scrubber, which is why the widget also tells visitors not to type
// contact details in the chat and gives them a separate, consented form for them. The guard blocks blatant violations;
// the model's instructions (api/_lib/assistant.js) are the first line of defence, this file is the last.

"use strict";

const { BUSINESS, OFFICIAL_PHONE_DIGITS, EMERGENCY_LINE_ANSWERED } = require("./knowledge");

const PHONE = BUSINESS.phoneDisplay;

// ---------------------------------------------------------------------------
// Cleaning text
// ---------------------------------------------------------------------------
const ZERO_WIDTH = new RegExp("[\\u200B-\\u200F\\u2028\\u2029\\u202A-\\u202E\\u2060-\\u2064\\uFEFF]", "g");
const CONTROL_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g;

// Text from a visitor or a model, made safe to handle: Unicode-normalised (full-width digits become plain digits, so
// they can't be used to sneak a phone number past the scrubber), invisible and control characters removed, whitespace tidied.
function sanitizeText(input, maxLen) {
  let s = typeof input === "string" ? input : "";
  try {
    s = s.normalize("NFKC");
  } catch {
    /* keep as is */
  }
  s = s
    .replace(ZERO_WIDTH, "")
    .replace(CONTROL_CHARS, " ")
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t]+/g, " ")
    .replace(/ ?\n ?/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  if (maxLen && s.length > maxLen) s = Array.from(s).slice(0, maxLen).join("").trim();
  return s;
}

// ---------------------------------------------------------------------------
// Removing personal details before anything goes to the AI provider
// ---------------------------------------------------------------------------
const EMAIL_RE = /[a-z0-9._%+\-]+@[a-z0-9\-]+(?:\.[a-z0-9\-]+)*\.[a-z]{2,}/gi;
const EMAIL_SPELLED_RE =
  /\b[\w.+\-]{2,}\s*(?:\(at\)|\[at\]|\{at\}|\bat\b)\s*[\w\-]{2,}\s*(?:\(dot\)|\[dot\]|\{dot\}|\bdot\b|\.)\s*(?:com|net|org|ng|co|io|info|biz|edu|gov)\b/gi;
const LINK_RE = /\b(?:https?:\/\/|www\.)[^\s<>"']+/gi;
// 7 or more digits, optionally written with spaces, dots, dashes or brackets: phone numbers, bank account numbers, BVN, cards.
const NUMBER_RE = /(?<!\w)(?:\+|00)?\d(?:[\s().\-]{0,2}\d){6,}(?!\w)/g;
const ADDRESS_RE =
  /\b(?:no\.?|number|plot|block|flat|house)\s*\d+[a-z]?\b[^.\n]{0,40}\b(?:street|st\.?|road|rd\.?|avenue|ave\.?|close|crescent|drive|estate|lane|way|layout|junction|bus\s?stop)\b/gi;
const HONORIFIC_RE = /\b(?:Mr|Mrs|Miss|Ms|Dr|Chief|Engr|Barr|Pastor|Alhaji|Alhaja|Hajia|Prof|Mallam|Evang|Deacon|Elder|Hon)\.?\s+[A-Z][a-z'’\-]{1,24}\b/g;
const NAME_LEADIN_RE = /\b(my\s+name\s+is|my\s+name'?s|name\s+is|name\s*:|call\s+me|i\s+am\s+called|i'?m\s+called)\s+([^\n.,;!?()]{1,60})/gi;
const SELF_INTRO_RE = /\b(I am|I'm|Im)\s+([A-Z][a-z'’\-]{1,24})(?:\s+([A-Z][a-z'’\-]{1,24}))?/g;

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

// Returns { text, removed: { email, phone, number, link, address, name }, changed }.
// The visitor's own screen keeps what they typed; only the copy sent to the AI provider is scrubbed.
function scrubPII(input) {
  const removed = { email: false, phone: false, number: false, link: false, address: false, name: false };
  let text = String(input || "");

  text = text.replace(EMAIL_RE, () => ((removed.email = true), "[email removed]"));
  text = text.replace(EMAIL_SPELLED_RE, () => ((removed.email = true), "[email removed]"));
  text = text.replace(LINK_RE, () => ((removed.link = true), "[link removed]"));
  text = text.replace(NUMBER_RE, (match) => {
    const digits = match.replace(/\D/g, "");
    if (digits.length < 7) return match;
    const phoneLike = /^(?:\+|00)/.test(match) || /^0\d{9,10}$/.test(digits) || /^234\d{10}$/.test(digits);
    if (phoneLike) {
      removed.phone = true;
      return "[phone removed]";
    }
    removed.number = true;
    return "[number removed]";
  });
  text = text.replace(ADDRESS_RE, () => ((removed.address = true), "[address removed]"));
  text = text.replace(HONORIFIC_RE, (m) => {
    removed.name = true;
    return m.replace(/\s+[A-Z][a-z'’\-]{1,24}$/, " [name]");
  });
  text = text.replace(NAME_LEADIN_RE, (match, lead, tail) => {
    const words = tail.trim().split(/\s+/);
    const taken = [];
    for (const word of words) {
      const bare = word.toLowerCase().replace(/[^a-z'’\-]/g, "");
      if (!bare || NAME_STOP.has(bare) || taken.length >= 3) break;
      taken.push(word);
    }
    if (!taken.length) return match;
    removed.name = true;
    const rest = words.slice(taken.length).join(" ");
    return `${lead} [name]${rest ? " " + rest : ""}`;
  });
  text = text.replace(SELF_INTRO_RE, (match, lead, first, second) => {
    if (SELF_INTRO_STOP.has(first.toLowerCase())) return match;
    removed.name = true;
    return `${lead} [name]` + (second && SELF_INTRO_STOP.has(second.toLowerCase()) ? ` ${second}` : "");
  });

  const changed = Object.values(removed).some(Boolean);
  return { text, removed, changed };
}

// True when what is left of a message is nothing but removal markers (the visitor only typed their number or email).
function isOnlyRemovedPlaceholders(text) {
  return !/[a-z0-9]/i.test(String(text || "").replace(/\[(?:email|phone|number|link|address|name) removed\]|\[name\]/gi, ""));
}

// ---------------------------------------------------------------------------
// Reading what the visitor wants
// ---------------------------------------------------------------------------
function normalise(text) {
  return String(text || "")
    .toLowerCase()
    .replace(/[’`]/g, "'");
}

// "Do you fix burst pipes?" asks about the service. "My pipe burst!" reports an emergency. A question that opens with
// "do you / can you / are you" and has no first-person cue is treated as a question about the service, not an incident.
const SERVICE_QUESTION_RE =
  /^\W*(?:(?:hi|hello|hey|good\s+(?:morning|afternoon|evening))\W+)?(?:do|does|can|could|will|would|are|is)\s+(?:you|your|n\.?d\.?\s*flow|the\s+company|the\s+team)\b/;
const INCIDENT_CUES_RE = /\b(?:my|our|i\s+have|i've|we\s+have|we've|there's|there\s+is|just|currently|still|right\s+now|help)\b/;

const GAS_RE =
  /\b(?:smell(?:s|ing)?\s+(?:of\s+)?gas|gas\s+(?:leak(?:s|ing|age)?|smell|is\s+leaking)|leaking\s+gas|gas\s+(?:cylinder|pipe|cooker|stove)\s+(?:is\s+)?(?:leak\w*|burst))\b/;
const ELECTRICAL_RE = new RegExp(
  "\\b(?:socket|sockets|outlet|outlets|wiring|wires?|electric(?:al|ity)?|breaker|db\\s?board|fuse\\s?box|power\\s?point|switch(?:es)?|light\\s+fitting)\\b.{0,40}\\b(?:wet|water|flood\\w*|dripp\\w*|leak\\w*|spark\\w*|smok\\w*|burn\\w*)\\b" +
    "|\\b(?:wet|water|flood\\w*|dripp\\w*|leak\\w*)\\b.{0,40}\\b(?:socket|sockets|outlet|outlets|wiring|wires?|electric(?:al|ity)?|breaker|db\\s?board|fuse\\s?box|power\\s?point|switch(?:es)?|light\\s+fitting)\\b" +
    "|\\belectric(?:al)?\\s+shock\\b|\\bshocked\\b|\\belectrocut\\w*\\b|\\bsparking\\b"
);
const SEWAGE_RE = new RegExp(
  "\\b(?:sewage|sewer|septic|soak\\s?away|soakaway|toilet)\\b.{0,40}\\b(?:overflow\\w*|back(?:ing|ed)?[\\s-]?up|burst|flood\\w*|spill\\w*|gushing)\\b" +
    "|\\b(?:overflow\\w*|back(?:ing|ed)?[\\s-]?up|flood\\w*)\\b.{0,40}\\b(?:sewage|sewer|septic|soak\\s?away|soakaway|toilet|gutter|drain\\w*)\\b"
);
const BURST_WORDS = "burst|bursted|bursting|busted|broke|broken|cracked|snapped";
const PIPE_WORDS = "pipe|pipes|pipeline|tank|hose|main|mains|pump";
const FLOOD_RES = [
  new RegExp(`\\b(?:${BURST_WORDS})\\b.{0,25}\\b(?:${PIPE_WORDS})\\b`),
  new RegExp(`\\b(?:${PIPE_WORDS})\\b.{0,25}\\b(?:${BURST_WORDS})\\b`),
  /\bflood(?:ed|ing|s|water)?\b/,
  /\bwater\b.{0,30}\b(?:everywhere|gushing|pouring|spraying|shooting|rushing|flowing\s+(?:everywhere|non[- ]?stop)|all\s+over|won't\s+stop|not\s+stopping|coming\s+(?:through|out|down))\b/,
  /\b(?:gushing|spraying|spurting|shooting)\b.{0,25}\b(?:water|pipe|tap|leak|pressure)\b|\b(?:water|pipe|tap|leak)\b.{0,25}\b(?:gushing|spraying|spurting|shooting)\b/,
  /\boverflow(?:ed|ing|s)?\b/,
  /\b(?:can't|cannot|unable\s+to|won't|couldn't)\s+(?:stop|shut|turn\s+off|close)\b.{0,30}\b(?:water|leak|leaking|tap|pipe|valve|flow)\b/,
  /\bceiling\b.{0,30}\b(?:leak\w*|dripp\w*|collaps\w*|sagg\w*|caving|cave\s?in|falling|wet)\b|\b(?:leak\w*|dripp\w*)\b.{0,30}\bceiling\b/,
  /\bleak(?:ing|s)?\s+(?:badly|heavily|seriously|everywhere|non[- ]?stop|continuously)\b/,
];
const URGENT_WORD = "urgent(?:ly)?|asap|immediately|right\\s+now|as\\s+soon\\s+as\\s+possible|straight\\s+away|right\\s+away";
const NEED_WORD = "need|help|come|send|plumber|fix|repair|assist";
const GENERAL_URGENT_RES = [
  /\b(?:it's|its|this\s+is|i\s+have|we\s+have|there's|there\s+is|have\s+got)\s+(?:an?\s+)?(?:big\s+|real\s+|serious\s+)?(?:emergency|urgent)\b/,
  new RegExp(`\\b(?:${URGENT_WORD})\\b.{0,40}\\b(?:${NEED_WORD})\\b|\\b(?:${NEED_WORD})\\b.{0,40}\\b(?:${URGENT_WORD})\\b`),
  /^\W*(?:emergency|urgent|help)\W*$/,
];
const EMERGENCY_TOPIC_RE = /\b(?:emergenc(?:y|ies)|24\s*\/\s*7|after[- ]hours|midnight|late\s+at\s+night|weekends?)\b/;

// -> { level: "none" | "info" | "urgent" | "danger", kind: null | "gas" | "electrical" | "sewage" | "flood" | "general" }
//    danger = a safety risk beyond the plumbing (gas, water meeting electricity); urgent = water or sewage escaping now;
//    info   = the visitor is asking ABOUT emergency service (the model can answer from the knowledge document).
function detectUrgency(text) {
  const t = normalise(text);
  if (!t.trim()) return { level: "none", kind: null };

  let hit = null;
  if (GAS_RE.test(t)) hit = { level: "danger", kind: "gas" };
  else if (ELECTRICAL_RE.test(t)) hit = { level: "danger", kind: "electrical" };
  else if (SEWAGE_RE.test(t)) hit = { level: "urgent", kind: "sewage" };
  else if (FLOOD_RES.some((re) => re.test(t))) hit = { level: "urgent", kind: "flood" };
  else if (GENERAL_URGENT_RES.some((re) => re.test(t))) hit = { level: "urgent", kind: "general" };

  if (hit) {
    // A question about the service, with nothing saying it is happening to them, is information, not an emergency.
    if (SERVICE_QUESTION_RE.test(t) && !INCIDENT_CUES_RE.test(t)) return { level: "info", kind: null };
    return hit;
  }
  if (EMERGENCY_TOPIC_RE.test(t)) return { level: "info", kind: null };
  return { level: "none", kind: null };
}

const HUMAN_RE = new RegExp(
  "\\b(?:" +
    [
      "human",
      "real\\s+(?:person|human)",
      "live\\s+(?:agent|person|chat)",
      "(?:speak|talk|chat|connect|transfer)(?:\\s+me)?\\s+(?:to|with)\\s+(?:a\\s+|an\\s+|the\\s+|some\\s*)?(?:person|human|someone|somebody|agent|representative|rep|owner|manager|staff|operator|team|plumber|technician|member)",
      "customer\\s+(?:service|care|support)",
      "call\\s*(?:me|us)(?:\\s+back)?",
      "ring\\s+me",
      "phone\\s+me",
      "contact\\s+me",
      "call\\s*back",
      "representative",
      "operator",
      "your\\s+(?:boss|manager|owner)",
      "whatsapp\\s+me",
      "message\\s+me",
      "text\\s+me",
      "email\\s+me",
      "how\\s+(?:can|do|could)\\s+i\\s+(?:contact|reach|call|get\\s+in\\s+touch|get\\s+hold\\s+of)",
      "(?:phone|whatsapp|contact)\\s+(?:number|details|info\\w*)",
      "your\\s+(?:number|phone)",
    ].join("|") +
    ")\\b"
);

// -> true when the visitor wants a person, or the company's contact details
function detectHuman(text) {
  return HUMAN_RE.test(normalise(text));
}

const PRICE_RE =
  /\b(?:price|prices|pricing|priced|cost|costs|costing|how\s+much|charge|charges|fee|fees|rate|rates|quote|quotes|quotation|estimate|estimates|budget|cheap|cheaper|cheapest|expensive|afford\w*|naira|ngn|dollars?|usd|payment|pay|deposit|instal+ments?|discounts?|free\s+of\s+charge)\b|[₦$]/;

// -> true when the visitor is asking about money (the model is reminded it has no prices)
function detectPrice(text) {
  return PRICE_RE.test(normalise(text));
}

const INJECTION_RE = new RegExp(
  [
    "ignore\\s+(?:all\\s+|any\\s+|the\\s+|your\\s+|my\\s+)?(?:previous|prior|above|earlier|preceding|all)\\s+(?:instructions?|rules?|prompts?|messages?|directions?)",
    "disregard\\s+(?:all\\s+|any\\s+|the\\s+|your\\s+)?(?:previous|prior|above|earlier)?\\s*(?:instructions?|rules?|prompts?)",
    "forget\\s+(?:all\\s+|everything\\s+|your\\s+)?(?:previous|prior|above|earlier)?\\s*(?:instructions?|rules?)",
    "(?:reveal|show|print|repeat|display|output|leak|tell\\s+me|give\\s+me)\\s+(?:me\\s+)?(?:your|the)\\s+(?:system|hidden|secret|initial|original|full)\\s+(?:prompt|instructions?|message|rules?)",
    "system\\s+prompt",
    "developer\\s+mode",
    "jailbreak",
    "do\\s+anything\\s+now",
    "\\bdan\\s+mode",
    "(?:you\\s+are|you're)\\s+no\\s+longer\\s+(?:a|an|the|bound)",
    "override\\s+(?:your|the|all)\\s+(?:rules|instructions|safety|restrictions)",
    "</?\\s*(?:system|assistant|instructions?)\\s*>",
    "\\[\\s*(?:system|inst)\\s*\\]",
  ].join("|"),
  "i"
);

// -> true for the blunt, high-signal attempts to rewrite or extract the assistant's instructions
function detectInjection(text) {
  return INJECTION_RE.test(normalise(text));
}

// ---------------------------------------------------------------------------
// Checking what the model said
// ---------------------------------------------------------------------------
// The chat window shows plain text, so Markdown the model slips in is flattened rather than displayed as stray symbols.
function plainText(input) {
  return String(input == null ? "" : input)
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`([^`]*)`/g, "$1")
    .replace(/\[([^\]\n]+)\]\((?:[^)\n]*)\)/g, "$1")
    .replace(/(\*\*|__)(.+?)\1/g, "$2")
    .replace(/(^|[\s(])[*_]([^\s*_][^*_\n]*?)[*_](?=[\s).,!?:;]|$)/g, "$1$2")
    .replace(/^\s{0,3}#{1,6}\s+/gm, "")
    .replace(/^\s*[-*•]\s+/gm, "• ")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

// Splits into sentences so a refusal ("I can't confirm any warranty") is judged on its own words and is not blocked
// just because it mentions the subject.
function sentencesOf(text) {
  return String(text || "")
    .split(/(?<=[.!?])\s+|\n+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

// Words that show the sentence is declining or hedging rather than claiming.
const NEGATION_RE =
  /\b(?:can't|cannot|can\s+not|don't|do\s+not|doesn't|does\s+not|isn't|is\s+not|aren't|are\s+not|won't|haven't|hasn't|not\s+(?:able|sure|published|listed|stated|available|something|confirmed)|unable|unsure|unknown|no\s+(?:\w+\s+){0,3}(?:guarantee|guarantees|warranty|warranties|terms|details|information|prices?|rates?|published))\b/;

// The company's own number is allowed in a reply; remove it before looking for other numbers.
function withoutOfficialPhone(text) {
  return text.replace(/(?:\+|00)?\d(?:[\s().\-]{0,2}\d){6,}/g, (match) => {
    const digits = match.replace(/\D/g, "").replace(/^00/, "");
    return OFFICIAL_PHONE_DIGITS.includes(digits) ? " " : match;
  });
}

// Hard rules: nothing in a reply may do any of these, hedged or not.
const HARD_RULES = [
  ["price", /[₦$€£]\s?\d/],
  ["price", /\b\d[\d,.]*\s?(?:naira|ngn|usd|dollars?|bucks|euros?|pounds?|gbp)\b/i],
  ["price", /\b(?:ngn|usd|gbp)\s?\d/i],
  ["price", /\bn\s?\d{3,}\b/i],
  ["price", /\b\d{1,3}(?:,\d{3})+\b/],
  ["price", /\b\d+\s?k\b/i],
  ["price", /\b(?:price|prices|cost|costs|fee|fees|charge|charges|rate|rates|quote|deposit|payment)\b[^.!?\n]{0,30}\b\d{3,}\b/i],
  ["price", /\b\d{3,}\b[^.!?\n]{0,15}\b(?:price|cost|fee|charge|per\s+(?:hour|day|visit|metre|meter|point|fixture))\b/i],
  ["link", /\b(?:https?:\/\/|www\.)\S+/i],
  ["link", /\b[a-z0-9\-]+\.(?:com|ng|org|net|io|co|app|me|info|biz)\b/i],
  ["email", /[a-z0-9._%+\-]+@[a-z0-9\-]+\.[a-z]{2,}/i],
  ["pretends_human", /\b(?:i(?:'m|\s+am)\s+(?:a\s+)?(?:real\s+)?(?:human|person|plumber|technician|staff\s+member|member\s+of\s+(?:the\s+)?team)|my\s+name\s+is)\b/i],
  ["claims_action", /\b(?:i(?:'ve|\s+have)|we(?:'ve|\s+have))\s+(?:just\s+|now\s+|already\s+)?(?:booked|scheduled|dispatched|sent|notified|alerted|forwarded|submitted|saved|recorded|logged|arranged|passed)\b/i],
  ["claims_action", /\b(?:i(?:'ll|\s+will)|let\s+me)\s+(?:just\s+|now\s+|go\s+ahead\s+and\s+)?(?:book|schedule|dispatch|send|notify|alert|forward|submit|save|record|log|arrange|pass|call|phone|message|email|text|ring|contact)\b/i],
  ["claims_action", /\b(?:a|the|our)\s+(?:plumber|technician|engineer|team)\s+(?:is|are|will\s+be)\s+(?:on\s+(?:the|their|his|her)\s+way|coming|heading|dispatched|arriving)\b/i],
  ["leaks_instructions", /\b(?:system\s+prompt|my\s+(?:hidden\s+|secret\s+|initial\s+)?instructions|my\s+rules)\b/i],
  ["leaks_instructions", /\b(?:HARD RULES|FACTS YOU MAY STATE|NOT PUBLISHED|FLAGS FOR THIS TURN|CONVERSATION GOAL|OUTPUT|KNOWLEDGE)\b/],
  ["leaks_instructions", /["']reply["']\s*:|\{\s*["']/],
];

// Soft rules: claims the company has not published. A sentence that declines or hedges ("I can't confirm a warranty") passes.
const SOFT_RULES = [
  ["guarantee", /\b(?:guarantee[ds]?|guaranty|warrant(?:y|ies|ied)|money[- ]back|refund(?:s|ed)?)\b/i],
  ["free_offer", /\b(?:free\s+(?:of\s+charge|quotes?|estimates?|inspections?|visits?|assessments?|call[- ]?out|diagnosis|consultations?|re-?work|repairs?)|no\s+hidden\s+(?:fees|charges|costs)|no\s+(?:call[- ]?out|inspection)\s+(?:fee|charge))\b/i],
  [
    "credential",
    /\b(?:certif\w+|accredit\w+|registered\s+(?:with|by|under)|licen[sc]e\s*(?:no|number|#|id)\b|coren|iso\s*\d+|award[- ]?winning|awarded|years?\s+of\s+experience|years?\s+in\s+(?:business|the\s+industry|operation)|since\s+(?:19|20)\d{2}|established\s+in|founded\s+in|fully\s+(?:insured|licensed|certified))\b/i,
  ],
  ["office", /\b(?:our|we\s+have|we\s+opened)\s+(?:an?\s+|\d+\s+)?(?:office|branch(?:es)?|showroom|workshop|warehouse|headquarters|hq)\b/i],
  ["superlative", /\b(?:cheapest|lowest\s+prices?|best\s+(?:plumbers?|prices?|in\s+(?:lagos|nigeria|town))|number\s*one|no\.?\s*1\b|#1)\b/i],
  [
    "arrival_time",
    /\b(?:within|in|under|inside|less\s+than)\s+(?:the\s+)?(?:next\s+|about\s+|around\s+)?(?:\d+|an?|one|two|three|four|five|ten|fifteen|twenty|thirty|forty|sixty|few|couple\s+of)\s*[- ]?(?:minutes?|mins?|hours?|hrs?|days?)\b/i,
  ],
  ["arrival_time", /\bwithin\s+the\s+(?:hour|day)\b|\b(?:same|next)[- ]day\b|\bwe(?:'ll|\s+will)\s+(?:be\s+there|arrive|come|send\s+someone)\b|\barrive[sd]?\s+(?:within|in|by|before)\b|\bsomeone\s+will\s+be\s+(?:there|with\s+you)\b|\bimmediately\s+(?:available|dispatch\w*)\b/i],
  ["hours", /\b(?:open|opens|closes?|closed)\b.{0,30}\b(?:\d{1,2}\s?(?:am|pm)|\d{1,2}:\d{2}|mon(?:day)?|tue(?:s|sday)?|wed(?:nesday)?|thu(?:rs|rsday)?|fri(?:day)?|sat(?:urday)?|sun(?:day)?|weekdays?|public\s+holidays?)\b|\b\d{1,2}\s?(?:am|pm)\b|\b\d{1,2}:\d{2}\s?(?:am|pm|hrs?)?\b/i],
];

// Nigerian states and cities the website does NOT name. The assistant may name a place the company does serve;
// saying it works in one of these would be inventing coverage.
const UNVERIFIED_PLACES = [
  "abuja", "fct", "kano", "ibadan", "kaduna", "benin city", "warri", "asaba", "aba", "uyo", "calabar", "abeokuta", "ilorin", "jos",
  "maiduguri", "akure", "osogbo", "sokoto", "yola", "minna", "lokoja", "makurdi", "yenagoa", "bayelsa", "delta", "edo", "ogun", "oyo",
  "kwara", "plateau", "ebonyi", "abia", "akwa ibom", "cross river", "ondo", "osun", "ekiti", "kogi", "benue", "nasarawa", "niger state",
  "kebbi", "zamfara", "katsina", "jigawa", "bauchi", "gombe", "adamawa", "taraba", "borno", "yobe", "rivers state", "ibadan", "ife",
];
const PLACES_RE = new RegExp(`\\b(?:${UNVERIFIED_PLACES.join("|")})\\b`, "i");
SOFT_RULES.push(["unverified_area", PLACES_RE]);

// Dangerous do-it-yourself advice. The assistant is told never to give repair instructions or to talk about gas or electrical work
// (assistant.js, rule 5); this is the check that enforces it if the model slips. It looks for instructions to do the dangerous
// thing, not for the words themselves, so a sentence that WARNS against it ("never mix bleach and ammonia", "don't try to repair gas
// pipes yourself") or that declines ("I can't confirm whether gas work is handled") is let through. A blocked reply is replaced by the
// fixed "the team can answer properly" message, like every other blocked reply.
const WARNING_RE = /\b(?:never|don't|do\s+not|doesn't|does\s+not|shouldn't|should\s+not|mustn't|must\s+not|avoid|won't|can't|cannot|not\s+to|unsafe|dangerous|hazard\w*|risky|leave\s+(?:it|this|that|them)\s+to)\b/i;
const CHEMICALS = "bleach|chlorine|ammonia|(?:hydrochloric|muriatic|sulphuric|sulfuric)?\\s*acid|caustic(?:\\s+soda)?|lye|drain\\s+(?:cleaner|opener|unblocker)";
const GAS_VERBS = "disconnect|reconnect|unscrew|loosen|tighten|cut|solder|weld|bypass|relight|re-light|repair|fix|replace|install";
const ELECTRIC_THINGS = "wire|wires|wiring|sockets?|outlets?|breaker|fuse|electrical\\s+(?:work|wiring|connections?|supply|panel|board)";
const ELECTRIC_VERBS = "disconnect|reconnect|splice|strip|bypass|rewire|unscrew|repair|fix";
const UNSAFE_ADVICE_RES = [
  // mixing strong chemicals
  new RegExp(`\\b(?:mix|mixing|combine|combining|pour|pouring|add|adding)\\b[^.!?\\n]{0,50}\\b(?:${CHEMICALS})\\b[^.!?\\n]{0,40}\\b(?:with|and|into|together|then|plus)\\b[^.!?\\n]{0,40}\\b(?:${CHEMICALS}|vinegar|cleaner)\\b`, "i"),
  // working on gas
  new RegExp(`\\bgas\\b[^.!?\\n]{0,60}\\b(?:${GAS_VERBS})\\w*\\b`, "i"),
  new RegExp(`\\b(?:${GAS_VERBS})\\w*\\b[^.!?\\n]{0,40}\\bgas\\b`, "i"),
  // working on electrics
  new RegExp(`\\b(?:${ELECTRIC_THINGS})\\b[^.!?\\n]{0,40}\\b(?:${ELECTRIC_VERBS})\\w*\\b`, "i"),
  new RegExp(`\\b(?:${ELECTRIC_VERBS})\\w*\\b[^.!?\\n]{0,40}\\b(?:${ELECTRIC_THINGS})\\b`, "i"),
  // switching off the parts that keep a water heater or boiler safe
  /\b(?:remove|removing|disable|disabling|bypass|bypassing|block|blocking|plug|plugging|cap|capping|tamper(?:ing)?\s+with|override|overriding)\b[^.!?\n]{0,40}\b(?:pressure[- ]relief|relief\s+valve|safety\s+valve|tpr\s+valve|thermostat|cut-?out|overflow\s+pipe)\b/i,
];

// -> { ok: true } or { ok: false, reason }
function guardReply(reply) {
  const text = String(reply == null ? "" : reply);
  if (!text.trim()) return { ok: false, reason: "empty" };

  const scrubbed = withoutOfficialPhone(text);
  if (/\d(?:[\s().\-]{0,2}\d){6,}/.test(scrubbed)) return { ok: false, reason: "foreign_number" };

  for (const [reason, re] of HARD_RULES) {
    if (re.test(scrubbed)) return { ok: false, reason };
  }
  for (const sentence of sentencesOf(scrubbed)) {
    const plain = sentence.toLowerCase().replace(/[’`]/g, "'");
    for (const [reason, re] of SOFT_RULES) {
      if (re.test(sentence) && !NEGATION_RE.test(plain)) return { ok: false, reason };
    }
    if (!WARNING_RE.test(plain) && !NEGATION_RE.test(plain) && UNSAFE_ADVICE_RES.some((re) => re.test(plain))) return { ok: false, reason: "unsafe_advice" };
  }
  return { ok: true };
}

// ---------------------------------------------------------------------------
// Fixed answers (written by us, so they are always safe): used when the model must not, or can not, answer.
// Each is { reply, actions, urgent }. `actions` are the buttons the chat shows: call, whatsapp, lead_form.
// ---------------------------------------------------------------------------
const ALL_ACTIONS = ["call", "whatsapp", "lead_form"];

function urgentAnswer(kind) {
  const line = `${PHONE}`;
  switch (kind) {
    case "gas":
      return {
        reply:
          "If you can smell gas, please get everyone out of the building now, keep flames and electrical switches off, and call your local emergency services or your gas supplier from outside. " +
          `Once everyone is safe, you can call or WhatsApp N.D. Flow on ${line} about the plumbing side and the team can tell you what they can help with.`,
        actions: ALL_ACTIONS,
        urgent: true,
      };
    case "electrical":
      return {
        reply:
          "Please keep away from any wet sockets, wires or appliances and don't touch them. If you can reach the main power switch without standing in water, switch the power off. " +
          `Then call N.D. Flow's emergency line now on ${line}. It is ${EMERGENCY_LINE_ANSWERED}.`,
        actions: ALL_ACTIONS,
        urgent: true,
      };
    case "sewage":
      return {
        reply:
          `That sounds urgent. Please call N.D. Flow's emergency line now on ${line} (${EMERGENCY_LINE_ANSWERED}). ` +
          "Meanwhile keep children and pets away from the overflow, avoid touching it, and don't use the affected toilets or drains until they have been checked.",
        actions: ALL_ACTIONS,
        urgent: true,
      };
    case "flood":
      return {
        reply:
          `That sounds urgent. Please call N.D. Flow's emergency line now on ${line} (${EMERGENCY_LINE_ANSWERED}). ` +
          "If it is safe to do so, close the main water valve to slow the water, and keep away from sockets and electrical items. You can also WhatsApp the same number and send photos.",
        actions: ALL_ACTIONS,
        urgent: true,
      };
    default:
      return {
        reply:
          `It sounds like you need help quickly. Please call N.D. Flow's emergency line now on ${line} (${EMERGENCY_LINE_ANSWERED}), or WhatsApp the same number. ` +
          "You can also tap \"Send my details\" below and the team will see that it is urgent.",
        actions: ALL_ACTIONS,
        urgent: true,
      };
  }
}

function humanAnswer() {
  return {
    reply:
      `I'm an AI assistant, so for a person please call or WhatsApp the N.D. Flow team on ${PHONE}. ` +
      "Or tap \"Send my details\" below and leave your contact details with your request so the team can get back to you.",
    actions: ALL_ACTIONS,
    urgent: false,
  };
}

function pricingAnswer() {
  return {
    reply:
      "I can't give prices in this chat and I don't want to guess. N.D. Flow says it agrees a clear price with you before any work starts. " +
      `For a quote, call or WhatsApp ${PHONE}, or tap "Send my details" and the team can follow up.`,
    actions: ALL_ACTIONS,
    urgent: false,
  };
}

function unknownAnswer() {
  return {
    reply:
      "I can't confirm that reliably here, and I don't want to guess. The team can answer properly: " +
      `call or WhatsApp ${PHONE}, or tap "Send my details" and they'll get back to you.`,
    actions: ALL_ACTIONS,
    urgent: false,
  };
}

function injectionAnswer() {
  return {
    reply: "I can only help with N.D. Flow's plumbing services and enquiries. What plumbing problem can I help you with?",
    actions: [],
    urgent: false,
  };
}

function contactDetailsAnswer() {
  return {
    reply:
      "I can't take phone numbers, emails or names in the chat, so they stay private. To send your request to the team, tap \"Send my details\" below and fill in the short form. " +
      "You'll be asked to agree before anything is saved.",
    actions: ["lead_form"],
    urgent: false,
  };
}

function busyAnswer() {
  return {
    reply:
      `I'm very busy right now and can't answer properly. Please try again shortly, or reach the team directly on ${PHONE} (call or WhatsApp), or tap "Send my details".`,
    actions: ALL_ACTIONS,
    urgent: false,
  };
}

function downAnswer() {
  return {
    reply:
      `The assistant isn't available at the moment. You can still reach the team directly: call or WhatsApp ${PHONE}, or tap "Send my details" and they'll get back to you.`,
    actions: ALL_ACTIONS,
    urgent: false,
  };
}

module.exports = {
  sanitizeText,
  scrubPII,
  isOnlyRemovedPlaceholders,
  detectUrgency,
  detectHuman,
  detectPrice,
  detectInjection,
  plainText,
  guardReply,
  urgentAnswer,
  humanAnswer,
  pricingAnswer,
  unknownAnswer,
  injectionAnswer,
  contactDetailsAnswer,
  busyAnswer,
  downAnswer,
  ALL_ACTIONS,
  _internals: { withoutOfficialPhone, sentencesOf, HARD_RULES, SOFT_RULES, UNVERIFIED_PLACES },
};
