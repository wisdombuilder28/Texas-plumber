// api/lead.js  —  POST /api/lead   (a visitor sends their details to the team)
//
// This is the ONLY way a customer enquiry gets into the database, and it is deliberately separate from the AI chat:
//   - the AI provider never sees these details (api/chat.js scrubs contact details out of every chat message),
//   - the browser has NO direct write access to the `enquiries` collection (firestore.rules denies it; this endpoint writes
//     with the server's service account, the same method api/engagement.js and api/videos.js already use),
//   - nothing is stored unless the visitor ticked the consent box (and the wording version they saw is stored with it),
//   - every field is validated here; unknown fields are ignored; timestamps come from the server's clock, never the browser's.
//
// Abuse protection: same-site only, JSON only, 8 KB at most, a hidden "company" box that bots fill in (silently ignored),
// and per-visitor rate limits. A repeated submission (double tap, retry on a bad connection) is recognised by its
// submission id and does not create a second enquiry.

"use strict";

const { ApiError, jsonResponse, requireMethod, checkOrigin, clientIp, readJsonBody, makeResponder } = require("./_lib/http");
const { createLimiter, checkAll } = require("./_lib/ratelimit");
const firebase = require("./_lib/firebase");
const leads = require("./_lib/leads");

const COLLECTION = "enquiries";

function makeHandler(deps = {}) {
  const ctx = firebase.createContext(deps);

  // Generous for real people (including many phones sharing one mobile-network address), tight for scripts.
  const burst = createLimiter({ windowMs: 10 * 60 * 1000, max: 8 });
  const daily = createLimiter({ windowMs: 24 * 60 * 60 * 1000, max: 30 });

  async function handle(req) {
    requireMethod(req, ["POST"]);
    checkOrigin(req);

    const limit = checkAll([burst, daily], clientIp(req), ctx.now().getTime());
    if (!limit.ok) {
      throw new ApiError(
        429,
        "rate_limited",
        "You've sent several requests in a short time. Please wait a little, or call or WhatsApp us instead.",
        { retryAfterSec: limit.retryAfterSec },
        { "Retry-After": String(limit.retryAfterSec) }
      );
    }

    const body = await readJsonBody(req, leads.LIMITS.maxBodyBytes);
    const checked = leads.validateLead(body);

    if (checked.honeypot) return jsonResponse(200, { ok: true }); // a bot: say thanks, store nothing
    if (!checked.ok) {
      throw new ApiError(400, "invalid", "Please check the highlighted details and try again.", { errors: checked.errors });
    }

    const serviceAccount = firebase.parseServiceAccount(ctx.env.FIREBASE_SERVICE_ACCOUNT_JSON);
    if (!serviceAccount) {
      console.error("[lead] FIREBASE_SERVICE_ACCOUNT_JSON is missing or unreadable");
      throw new ApiError(503, "not_configured", "Sending details isn't available right now. Please call or WhatsApp us instead.");
    }

    const accessToken = await firebase.getGoogleAccessToken(ctx, serviceAccount);
    const id = leads.enquiryId(checked.submissionId);
    const outcome = await firebase.createDocument(ctx, serviceAccount, accessToken, COLLECTION, id, checked.value, ["createdAt", "updatedAt", "consentAt"]);

    // `duplicate` means this exact submission was already saved: the visitor still just sees "sent".
    return jsonResponse(200, { ok: true, duplicate: !outcome.created });
  }

  return makeResponder("lead", handle, (error) => firebase.storeErrorResponse(error));
}

const handler = makeHandler();
handler.makeHandler = makeHandler;
handler._internals = { COLLECTION };

module.exports = handler;
