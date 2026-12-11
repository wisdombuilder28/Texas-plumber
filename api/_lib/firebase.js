// api/_lib/firebase.js
//
// The server-side Firebase pieces the enquiry endpoints need (api/lead.js and api/enquiries.js). Zero dependencies:
// Node's built-in crypto + fetch, exactly the method api/engagement.js, api/videos.js and api/analytics.js already use
// (firebase-admin is deliberately NOT used: it crashed the serverless runtime on boot, see api/analytics.js).
//
// It signs in as the service account in FIREBASE_SERVICE_ACCOUNT_JSON (already set in Vercel for analytics and videos).
// That account works as the SERVER, so Firestore security rules don't apply to it: the browser can never read or write
// the `enquiries` collection directly, only through the validated endpoints that use this file.
//
// What is in here:
//   createContext          the per-endpoint "toolbox" (env, fetch, clock, cache), injectable so tests need no network
//   verifyAdmin            valid Firebase login + the user is listed in Firestore admins/{uid}   (same rule as analytics.js)
//   Firestore helpers      createDocument (refuses to overwrite), getDocument, patchDocument (named fields only),
//                          deleteDocument, listRecent
//   storeErrorResponse     turns a StoreError into a safe JSON answer (details go to the server log only)

"use strict";

const crypto = require("crypto");
const { jsonResponse, getHeader } = require("./http");

const DATASTORE = "https://www.googleapis.com/auth/datastore";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const SECURE_TOKEN_CERTS = "https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com";
const FIRESTORE_API = "https://firestore.googleapis.com/v1";

const UID_RE = /^[A-Za-z0-9._:-]{1,128}$/; // Firebase user ids

// A Firestore document id that is safe to put in a path: no slashes, and not one of the names Firestore reserves.
function safeSegment(value) {
  return value !== "." && value !== ".." && !/^__.*__$/.test(value);
}

// A problem talking to Firestore. kind: "denied" | "unavailable" | "conflict" | "not_found" | "other"
class StoreError extends Error {
  constructor(kind, httpStatus, googleStatus, message) {
    super(message || googleStatus || `Firestore HTTP ${httpStatus}`);
    this.kind = kind;
    this.httpStatus = httpStatus;
    this.googleStatus = googleStatus;
  }
}

// The toolbox each endpoint builds once. Everything that touches the outside world is passed in, so tests can fake it.
function createContext(deps = {}) {
  return {
    env: deps.env || process.env,
    fetch: deps.fetch || ((...args) => fetch(...args)),
    now: deps.now || (() => new Date()),
    cache: { google: null, certs: null, certsUntil: 0, certsFetchedAt: 0 }, // kept between calls while the server instance stays warm
  };
}

// ---------------------------------------------------------------------------
// Service account sign-in
// ---------------------------------------------------------------------------
function normalizePrivateKey(privateKey) {
  return String(privateKey || "").replace(/\\n/g, "\n").replace(/\r\n/g, "\n").trim();
}

function parseServiceAccount(raw) {
  if (!raw) return null;
  let text = String(raw).trim().replace(/^﻿/, "");
  if (
    (text.startsWith("'") && text.endsWith("'") && !text.startsWith("'{")) ||
    (text.startsWith('"') && text.endsWith('"') && !text.startsWith('"{'))
  ) {
    text = text.slice(1, -1);
  }
  let parsed = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    try {
      parsed = JSON.parse(Buffer.from(text, "base64").toString("utf8"));
    } catch {
      return null;
    }
  }
  if (!parsed || typeof parsed !== "object") return null;
  if (!parsed.project_id || !parsed.client_email || !parsed.private_key) return null;
  parsed.private_key = normalizePrivateKey(parsed.private_key);
  if (!parsed.private_key.includes("BEGIN PRIVATE KEY")) return null;
  return parsed;
}

function base64url(input) {
  return Buffer.from(input).toString("base64").replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
}

function signJwt(payload, privateKey) {
  const header = base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const body = base64url(JSON.stringify(payload));
  const data = `${header}.${body}`;
  const signer = crypto.createSign("RSA-SHA256");
  signer.update(data);
  signer.end();
  const signature = signer.sign(privateKey, "base64").replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
  return `${data}.${signature}`;
}

async function getGoogleAccessToken(ctx, serviceAccount) {
  const now = Math.floor(ctx.now().getTime() / 1000);
  const cached = ctx.cache.google;
  if (cached && cached.exp > now + 60 && cached.email === serviceAccount.client_email) return cached.token;
  const assertion = signJwt(
    {
      iss: serviceAccount.client_email,
      sub: serviceAccount.client_email,
      aud: TOKEN_URL,
      iat: now,
      exp: now + 3600,
      scope: DATASTORE,
    },
    serviceAccount.private_key
  );
  let res;
  try {
    res = await ctx.fetch(TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion }),
    });
  } catch (error) {
    throw new StoreError("unavailable", 0, "NETWORK", `Could not reach Google sign-in: ${error && error.message}`);
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.access_token) {
    // A busy or unreachable Google is worth trying again later; a refused key is a setup problem.
    const kind = res.status === 429 || res.status >= 500 ? "unavailable" : "denied";
    throw new StoreError(kind, res.status, String(data.error || ""), `Google access token failed: ${data.error_description || data.error || `token HTTP ${res.status}`}`);
  }
  ctx.cache.google = {
    token: data.access_token,
    exp: now + Number(data.expires_in || 3600),
    email: serviceAccount.client_email,
  };
  return ctx.cache.google.token;
}

// ---------------------------------------------------------------------------
// Checking a Firebase login (the ID token the admin page sends)
// ---------------------------------------------------------------------------
// Not being able to FETCH Google's certificates is our problem (or Google's), never the user's: it is tagged so the
// user is told "try again later" and not "sign in again".
function certsUnavailable(message) {
  const error = new Error(message);
  error.infrastructure = true;
  return error;
}

async function getSecureTokenCerts(ctx, force) {
  if (!force && ctx.cache.certs && ctx.now().getTime() < ctx.cache.certsUntil) return ctx.cache.certs;
  let res;
  try {
    res = await ctx.fetch(SECURE_TOKEN_CERTS);
  } catch (error) {
    throw certsUnavailable(`Could not fetch Firebase signing certs: ${error && error.message}`);
  }
  if (!res.ok) throw certsUnavailable(`Could not fetch Firebase signing certs (HTTP ${res.status})`);
  try {
    ctx.cache.certs = await res.json();
  } catch {
    throw certsUnavailable("Firebase signing certs came back unreadable");
  }
  const cacheControl = (res.headers && res.headers.get && res.headers.get("cache-control")) || "";
  const maxAge = Number((/max-age=(\d+)/.exec(cacheControl) || [])[1] || 3600);
  ctx.cache.certsUntil = ctx.now().getTime() + maxAge * 1000;
  ctx.cache.certsFetchedAt = ctx.now().getTime();
  return ctx.cache.certs;
}

// Own properties only: a token naming "__proto__" or "constructor" as its key must not find anything.
function certFor(certs, kid) {
  return typeof kid === "string" && certs && Object.prototype.hasOwnProperty.call(certs, kid) ? certs[kid] : null;
}

function decodeJwt(token) {
  const parts = String(token || "").split(".");
  if (parts.length !== 3) throw new Error("Malformed Firebase ID token");
  const [headerPart, payloadPart, signaturePart] = parts;
  return {
    header: JSON.parse(Buffer.from(headerPart, "base64url").toString("utf8")),
    payload: JSON.parse(Buffer.from(payloadPart, "base64url").toString("utf8")),
    data: `${headerPart}.${payloadPart}`,
    signature: signaturePart,
  };
}

async function verifyFirebaseIdToken(ctx, token, projectId) {
  const decoded = decodeJwt(token);
  const now = Math.floor(ctx.now().getTime() / 1000);
  const { header, payload } = decoded;
  if (header.alg !== "RS256") throw new Error("Unexpected token algorithm");
  if (payload.aud !== projectId) throw new Error("Token audience does not match this Firebase project");
  if (payload.iss !== `https://securetoken.google.com/${projectId}`) throw new Error("Token issuer does not match this Firebase project");
  if (typeof payload.sub !== "string" || !payload.sub) throw new Error("Token is missing a user id");
  if (Number(payload.exp || 0) <= now) throw new Error("Token has expired");
  if (Number(payload.iat || 0) > now + 60) throw new Error("Token is not yet valid");
  if (payload.auth_time && Number(payload.auth_time) > now + 60) throw new Error("Token sign-in time is in the future");
  let cert = certFor(await getSecureTokenCerts(ctx), header.kid);
  if (!cert && ctx.now().getTime() - (ctx.cache.certsFetchedAt || 0) > 60 * 1000) {
    // Google rotates its signing keys. A login made with a brand-new key must not be refused until the saved copy runs
    // out, so ask once more (at most once a minute, so a garbage token can't be used to make us fetch over and over).
    cert = certFor(await getSecureTokenCerts(ctx, true), header.kid);
  }
  if (!cert) throw new Error("Unknown token signing key");
  const verifier = crypto.createVerify("RSA-SHA256");
  verifier.update(decoded.data);
  verifier.end();
  if (!verifier.verify(cert, decoded.signature, "base64url")) throw new Error("Token signature is invalid");
  return payload;
}

// ---------------------------------------------------------------------------
// Firestore over REST, signed in as the service account
// ---------------------------------------------------------------------------
function resourceName(serviceAccount, path) {
  return `projects/${serviceAccount.project_id}/databases/(default)/documents/${path}`;
}

function documentUrl(serviceAccount, path) {
  const encoded = path.split("/").map(encodeURIComponent).join("/");
  return `${FIRESTORE_API}/projects/${encodeURIComponent(serviceAccount.project_id)}/databases/(default)/documents/${encoded}`;
}

function classifyFailure(httpStatus, googleStatus) {
  if (httpStatus === 401 || httpStatus === 403 || googleStatus === "PERMISSION_DENIED" || googleStatus === "UNAUTHENTICATED") return "denied";
  if (httpStatus === 404 || googleStatus === "NOT_FOUND") return "not_found";
  // ABORTED is a busy-database hiccup (safe to retry), so it is "unavailable", NOT a conflict: otherwise a busy moment could be
  // mistaken for "this enquiry already exists" and the visitor's details would be dropped while they are told "sent".
  if (googleStatus === "ABORTED") return "unavailable";
  if (httpStatus === 409 || googleStatus === "ALREADY_EXISTS" || googleStatus === "FAILED_PRECONDITION") return "conflict";
  if (httpStatus === 429 || httpStatus >= 500 || googleStatus === "UNAVAILABLE" || googleStatus === "DEADLINE_EXCEEDED" || googleStatus === "RESOURCE_EXHAUSTED") return "unavailable";
  return "other";
}

async function storeFetch(ctx, url, init) {
  try {
    return await ctx.fetch(url, init);
  } catch (error) {
    throw new StoreError("unavailable", 0, "NETWORK", `Could not reach Firestore: ${error && error.message}`);
  }
}

async function failureFrom(res) {
  const data = await res.json().catch(() => ({}));
  const first = Array.isArray(data) ? data[0] : data; // runQuery reports some errors as a one-item list
  const googleStatus = String((first && first.error && first.error.status) || "");
  const message = String((first && first.error && first.error.message) || "");
  return new StoreError(classifyFailure(res.status, googleStatus), res.status, googleStatus, message);
}

// --- Firestore's typed JSON values <-> plain JavaScript values -------------
function encodeValue(value) {
  if (value === null || value === undefined) return { nullValue: null };
  if (typeof value === "string") return { stringValue: value };
  if (typeof value === "boolean") return { booleanValue: value };
  if (typeof value === "number") return Number.isInteger(value) ? { integerValue: String(value) } : { doubleValue: value };
  if (value instanceof Date) return { timestampValue: value.toISOString() };
  if (Array.isArray(value)) return { arrayValue: { values: value.map(encodeValue) } };
  return { mapValue: { fields: encodeFields(value) } };
}

function encodeFields(object) {
  const fields = {};
  for (const [key, value] of Object.entries(object || {})) fields[key] = encodeValue(value);
  return fields;
}

function decodeValue(value) {
  if (!value || typeof value !== "object") return null;
  if ("stringValue" in value) return value.stringValue;
  if ("booleanValue" in value) return value.booleanValue;
  if ("integerValue" in value) return Number(value.integerValue);
  if ("doubleValue" in value) return Number(value.doubleValue);
  if ("timestampValue" in value) return value.timestampValue;
  if ("nullValue" in value) return null;
  if ("arrayValue" in value) return ((value.arrayValue && value.arrayValue.values) || []).map(decodeValue);
  if ("mapValue" in value) return decodeFields((value.mapValue && value.mapValue.fields) || {});
  return null;
}

function decodeFields(fields) {
  const object = {};
  for (const [key, value] of Object.entries(fields || {})) object[key] = decodeValue(value);
  return object;
}

function lastSegment(name) {
  return String(name || "").split("/").pop();
}

function serverTimes(fieldNames) {
  return (fieldNames || []).map((fieldPath) => ({ fieldPath, setToServerValue: "REQUEST_TIME" }));
}

// Several writes that all happen, or none do. Resolves { ok: true, data } or { ok: false, error: StoreError }.
async function firestoreCommit(ctx, serviceAccount, accessToken, writes) {
  const url = `${FIRESTORE_API}/projects/${encodeURIComponent(serviceAccount.project_id)}/databases/(default)/documents:commit`;
  const res = await storeFetch(ctx, url, {
    method: "POST",
    headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({ writes }),
  });
  if (res.ok) return { ok: true, data: await res.json().catch(() => ({})) };
  return { ok: false, error: await failureFrom(res) };
}

// Firestore says "that document isn't there" as NOT_FOUND (404) for an update, and some preconditions fail as
// FAILED_PRECONDITION. Both mean "missing" here; anything else (ABORTED, outages...) is a real failure.
function isMissing(error) {
  return error.kind === "not_found" || (error.kind === "conflict" && error.googleStatus === "FAILED_PRECONDITION");
}

// Creates collection/id and REFUSES to overwrite: the write carries the condition "must not exist yet".
//   -> { created: true }   or   { created: false } when that id is already taken (a repeat of the same submission)
// `timeFields` are filled in with the SERVER's clock, never a time sent by the browser.
async function createDocument(ctx, serviceAccount, accessToken, collection, id, data, timeFields) {
  const write = {
    update: { name: resourceName(serviceAccount, `${collection}/${id}`), fields: encodeFields(data) },
    currentDocument: { exists: false },
  };
  if (timeFields && timeFields.length) write.updateTransforms = serverTimes(timeFields);
  const result = await firestoreCommit(ctx, serviceAccount, accessToken, [write]);
  if (result.ok) return { created: true };
  if (result.error.kind === "conflict") return { created: false };
  throw result.error;
}

// One document as { id, fields (plain values), createTime, updateTime }, or null if it doesn't exist.
async function getDocument(ctx, serviceAccount, accessToken, path) {
  const res = await storeFetch(ctx, documentUrl(serviceAccount, path), { headers: { Authorization: `Bearer ${accessToken}` } });
  if (res.status === 404) return null;
  if (!res.ok) throw await failureFrom(res);
  const doc = await res.json();
  return { id: lastSegment(doc.name), fields: decodeFields(doc.fields), createTime: doc.createTime, updateTime: doc.updateTime };
}

// Changes ONLY the named fields of an existing document (every other field is left exactly as it is).
//   -> true, or false when the document doesn't exist
async function patchDocument(ctx, serviceAccount, accessToken, collection, id, data, timeFields) {
  const write = {
    update: { name: resourceName(serviceAccount, `${collection}/${id}`), fields: encodeFields(data) },
    updateMask: { fieldPaths: Object.keys(data) },
    currentDocument: { exists: true },
  };
  if (timeFields && timeFields.length) write.updateTransforms = serverTimes(timeFields);
  const result = await firestoreCommit(ctx, serviceAccount, accessToken, [write]);
  if (result.ok) return true;
  if (isMissing(result.error)) return false;
  throw result.error;
}

// -> true, or false when there was nothing to delete
async function deleteDocument(ctx, serviceAccount, accessToken, collection, id) {
  const write = { delete: resourceName(serviceAccount, `${collection}/${id}`), currentDocument: { exists: true } };
  const result = await firestoreCommit(ctx, serviceAccount, accessToken, [write]);
  if (result.ok) return true;
  if (isMissing(result.error)) return false;
  throw result.error;
}

// The newest documents first, ordered by `createdAt` (a single-field ordering, which Firestore indexes by itself:
// no composite index to create). `before` (an ISO time) continues after that point for the next, older page.
async function listRecent(ctx, serviceAccount, accessToken, collection, { limit, before }) {
  const structuredQuery = {
    from: [{ collectionId: collection }],
    orderBy: [{ field: { fieldPath: "createdAt" }, direction: "DESCENDING" }],
    limit,
  };
  if (before) structuredQuery.startAt = { values: [{ timestampValue: before }], before: false };
  const url = `${FIRESTORE_API}/projects/${encodeURIComponent(serviceAccount.project_id)}/databases/(default)/documents:runQuery`;
  const res = await storeFetch(ctx, url, {
    method: "POST",
    headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({ structuredQuery }),
  });
  if (!res.ok) throw await failureFrom(res);
  const rows = await res.json().catch(() => []);
  return (Array.isArray(rows) ? rows : [])
    .filter((row) => row && row.document)
    .map((row) => ({
      id: lastSegment(row.document.name),
      fields: decodeFields(row.document.fields),
      createTime: row.document.createTime,
      updateTime: row.document.updateTime,
    }));
}

// ---------------------------------------------------------------------------
// Admin check: a valid Firebase login of THIS project, AND the user is listed in Firestore admins/{uid}.
// Same rule as api/analytics.js and api/videos.js. Resolves { ok: true, uid, serviceAccount, accessToken } or
// { ok: false, status, code, error } (the status/words the admin page already knows how to show).
// ---------------------------------------------------------------------------
async function verifyAdmin(ctx, req) {
  const serviceAccount = parseServiceAccount(ctx.env.FIREBASE_SERVICE_ACCOUNT_JSON);
  if (!serviceAccount) {
    return { ok: false, status: 501, code: "not_configured", error: "The server isn't connected to Firebase yet (FIREBASE_SERVICE_ACCOUNT_JSON)." };
  }

  const match = /^Bearer\s+(\S+)$/i.exec(String(getHeader(req, "authorization")).trim());
  if (!match) return { ok: false, status: 401, code: "auth", error: "Please sign in again." };

  let payload;
  try {
    payload = await verifyFirebaseIdToken(ctx, match[1], serviceAccount.project_id);
  } catch (error) {
    if (error && error.infrastructure) {
      console.error("Admin token could not be checked:", error.message);
      return { ok: false, status: 503, code: "unavailable", error: "Sign-in checks are unavailable for a moment. Try again shortly." };
    }
    console.error("Admin token rejected:", error && error.message);
    return { ok: false, status: 401, code: "auth", error: "Your session expired. Refresh the page and sign in again." };
  }

  // Every site visitor silently holds a valid anonymous login for this project. That is never an admin.
  if (payload.firebase && payload.firebase.sign_in_provider === "anonymous") {
    return { ok: false, status: 403, code: "forbidden", error: "Admin access required." };
  }

  const uid = String(payload.user_id || payload.sub || "");
  if (!UID_RE.test(uid) || !safeSegment(uid)) return { ok: false, status: 401, code: "auth", error: "Please sign in again." };

  const accessToken = await getGoogleAccessToken(ctx, serviceAccount); // a StoreError here is mapped by the endpoint
  const res = await storeFetch(ctx, documentUrl(serviceAccount, `admins/${uid}`), { headers: { Authorization: `Bearer ${accessToken}` } });
  if (res.status === 404) return { ok: false, status: 403, code: "forbidden", error: "Admin access required." };
  if (!res.ok) {
    console.error("Admin lookup failed:", res.status);
    return { ok: false, status: 500, code: "admin_check_failed", error: "Could not check admin access. Confirm the service account can read Firestore." };
  }
  return { ok: true, uid, serviceAccount, accessToken };
}

// A StoreError becomes a safe answer; anything else returns null so the generic handler deals with it.
// Details (Google's words) go to the server log only, never to the browser.
function storeErrorResponse(error, extraBody) {
  if (!(error instanceof StoreError)) return null;
  console.error("Firestore error:", error.kind, error.httpStatus, error.googleStatus, error.message);
  if (error.kind === "unavailable") {
    return jsonResponse(503, { ok: false, code: "store_unavailable", error: "The enquiry system is unavailable for a moment. Please try again shortly.", ...(extraBody || {}) });
  }
  if (error.kind === "denied") {
    return jsonResponse(500, { ok: false, code: "store_denied", error: "The server isn't allowed to use the enquiry database yet.", ...(extraBody || {}) });
  }
  return jsonResponse(500, { ok: false, code: "store", error: "Something went wrong on the server.", ...(extraBody || {}) });
}

module.exports = {
  StoreError,
  createContext,
  parseServiceAccount,
  signJwt,
  getGoogleAccessToken,
  verifyFirebaseIdToken,
  verifyAdmin,
  createDocument,
  getDocument,
  patchDocument,
  deleteDocument,
  listRecent,
  storeErrorResponse,
  safeSegment,
  UID_RE,
  _internals: { encodeFields, decodeFields, classifyFailure, resourceName, documentUrl },
};
