// api/enquiries.js  —  the admin dashboard's view of customer enquiries
//
//   GET    /api/enquiries?limit=50&before=<createdAt of the last one you have>   newest first
//   PATCH  /api/enquiries   { id, status?, notes? }                              change the status and/or the private notes
//   DELETE /api/enquiries   { id }                                               remove one enquiry for good
//
// Security:
//   - EVERY request must carry a valid Firebase login of this project AND the user must be listed in Firestore admins/{uid}.
//     That is the same rule api/analytics.js and api/videos.js use (see verifyAdmin in api/_lib/firebase.js). The anonymous
//     logins every site visitor silently holds are refused.
//   - Customers' personal details are readable ONLY through this endpoint: firestore.rules denies every direct browser read,
//     so no page, script or console in any browser can list the collection.
//   - PATCH can change only `status` and `notes`. A customer's own words and contact details are never editable here.
//
// Search and filtering happen in the admin page over the loaded enquiries, so no Firestore composite index is needed.

"use strict";

const { ApiError, jsonResponse, requireMethod, checkOrigin, clientIp, readJsonBody, makeResponder } = require("./_lib/http");
const { createLimiter } = require("./_lib/ratelimit");
const firebase = require("./_lib/firebase");
const leads = require("./_lib/leads");

const COLLECTION = "enquiries";
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 100;
const TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/;

function parseLimit(raw) {
  if (raw === undefined || raw === null || raw === "") return DEFAULT_LIMIT;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > MAX_LIMIT) throw new ApiError(400, "bad_limit", `limit must be a whole number from 1 to ${MAX_LIMIT}.`);
  return n;
}

function parseBefore(raw) {
  if (raw === undefined || raw === null || raw === "") return null;
  const text = String(raw);
  // Passed through exactly as Firestore wrote it (it keeps nanoseconds), so paging never skips or repeats an enquiry.
  if (!TIMESTAMP_RE.test(text)) throw new ApiError(400, "bad_before", "before must be a timestamp from a previous page.");
  return text;
}

function queryOf(req) {
  const raw = String(req.url || "");
  const index = raw.indexOf("?");
  return new URLSearchParams(index >= 0 ? raw.slice(index + 1) : "");
}

function makeHandler(deps = {}) {
  const ctx = firebase.createContext(deps);
  const perMinute = createLimiter({ windowMs: 60 * 1000, max: 120 });

  async function handle(req) {
    const method = requireMethod(req, ["GET", "PATCH", "DELETE"]);
    checkOrigin(req);

    const limit = perMinute.hit(clientIp(req), ctx.now().getTime());
    if (!limit.ok) {
      throw new ApiError(429, "rate_limited", "Too many requests. Please wait a moment.", { retryAfterSec: limit.retryAfterSec }, { "Retry-After": String(limit.retryAfterSec) });
    }

    const admin = await firebase.verifyAdmin(ctx, req);
    if (!admin.ok) throw new ApiError(admin.status, admin.code, admin.error);
    const { serviceAccount, accessToken } = admin;

    if (method === "GET") {
      const query = queryOf(req);
      const pageSize = parseLimit(query.get("limit"));
      const before = parseBefore(query.get("before"));
      // One extra row tells us whether there is another page without a second query.
      const rows = await firebase.listRecent(ctx, serviceAccount, accessToken, COLLECTION, { limit: pageSize + 1, before });
      const more = rows.length > pageSize;
      const page = rows.slice(0, pageSize).map(leads.publicEnquiry);
      const last = page[page.length - 1];
      return jsonResponse(200, { ok: true, enquiries: page, nextBefore: more && last ? last.createdAt : null });
    }

    const body = await readJsonBody(req, 4 * 1024);

    if (method === "PATCH") {
      const checked = leads.validatePatch(body);
      if (!checked.ok) throw new ApiError(400, "invalid", "That change isn't valid.", { errors: checked.errors });
      const found = await firebase.patchDocument(ctx, serviceAccount, accessToken, COLLECTION, checked.id, checked.patch, ["updatedAt"]);
      if (!found) throw new ApiError(404, "not_found", "That enquiry no longer exists. Refresh the list.");
      const doc = await firebase.getDocument(ctx, serviceAccount, accessToken, `${COLLECTION}/${checked.id}`);
      return jsonResponse(200, { ok: true, enquiry: doc ? leads.publicEnquiry(doc) : null });
    }

    // DELETE
    const id = typeof body.id === "string" && leads.ENQUIRY_ID_RE.test(body.id) ? body.id : null;
    if (!id) throw new ApiError(400, "invalid", "Unknown enquiry.");
    const removed = await firebase.deleteDocument(ctx, serviceAccount, accessToken, COLLECTION, id);
    if (!removed) throw new ApiError(404, "not_found", "That enquiry no longer exists. Refresh the list.");
    return jsonResponse(200, { ok: true });
  }

  return makeResponder("enquiries", handle, (error) => firebase.storeErrorResponse(error));
}

const handler = makeHandler();
handler.makeHandler = makeHandler;
handler._internals = { COLLECTION, parseLimit, parseBefore };

module.exports = handler;
