// api/_lib/http.js
//
// Small shared helpers for the three AI endpoints (api/chat.js, api/lead.js, api/enquiries.js).
// Zero dependencies, same style as api/engagement.js: Node built-ins only.
//
// The folder name starts with an underscore on purpose: Vercel does not turn files inside `api/_lib/` into
// serverless functions (they are only code the real endpoints require), so this adds no routes and does not
// count towards the Hobby plan's function limit.

"use strict";

// ---------------------------------------------------------------------------
// Errors and responses
// ---------------------------------------------------------------------------
class ApiError extends Error {
  // status: HTTP status | code: short machine word the browser can switch on | message: plain English for the visitor
  // extra: more fields merged into the JSON body | headers: extra response headers (Retry-After, Allow ...)
  constructor(status, code, message, extra, headers) {
    super(message || code);
    this.status = status;
    this.code = code;
    this.extra = extra || {};
    this.headers = headers || {};
  }
}

function jsonResponse(status, body, extraHeaders) {
  return {
    status,
    body,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      ...(extraHeaders || {}),
    },
  };
}

function sendNode(res, result) {
  res.statusCode = result.status;
  for (const [key, value] of Object.entries(result.headers || {})) res.setHeader(key, value);
  res.end(JSON.stringify(result.body));
}

function toWebResponse(result) {
  return new Response(JSON.stringify(result.body), { status: result.status, headers: result.headers });
}

function getHeader(req, name) {
  const headers = req.headers;
  if (!headers) return "";
  if (typeof headers.get === "function") return headers.get(name) || "";
  const value = headers[name.toLowerCase()] || headers[name];
  if (Array.isArray(value)) return value[0] || "";
  return value || "";
}

// ---------------------------------------------------------------------------
// Who is calling, and from where
// ---------------------------------------------------------------------------
// Vercel sets these itself and overwrites anything a visitor sends, so the first one present is the real client.
function clientIp(req) {
  const candidates = [
    getHeader(req, "x-vercel-forwarded-for"),
    getHeader(req, "x-real-ip"),
    String(getHeader(req, "x-forwarded-for") || "").split(",")[0],
  ];
  for (const candidate of candidates) {
    const value = String(candidate || "").trim();
    if (value && value.length <= 64) return value;
  }
  const socket = req.socket && req.socket.remoteAddress;
  return socket ? String(socket).slice(0, 64) : "unknown";
}

// A browser always names the website a request came from (the Origin header). If it names some OTHER website, a page
// on that other site is using our visitor's browser to call us: refuse. Requests with no Origin (curl, server to server,
// some same-site GETs) pass this check and are held back by the JSON-only rule in readJsonBody and by the rate limits.
function checkOrigin(req) {
  const origin = getHeader(req, "origin");
  if (!origin) return;
  let originHost = "";
  try {
    originHost = new URL(origin).host.toLowerCase();
  } catch {
    throw new ApiError(403, "origin", "That request isn't allowed.");
  }
  const own = String(getHeader(req, "x-forwarded-host") || getHeader(req, "host") || "")
    .split(",")[0]
    .trim()
    .toLowerCase();
  if (own && originHost === own) return;
  throw new ApiError(403, "origin", "That request isn't allowed from this website.");
}

function requireMethod(req, allowed) {
  const method = String(req.method || "GET").toUpperCase();
  if (!allowed.includes(method)) {
    throw new ApiError(405, "method", `Use ${allowed.join(" or ")}.`, {}, { Allow: allowed.join(", ") });
  }
  return method;
}

// ---------------------------------------------------------------------------
// Reading a JSON body safely
// ---------------------------------------------------------------------------
// Rules: it must say it is JSON (a page on another website cannot send that without our permission, which closes the
// "forged form post" door), it must be small, and it must parse to a plain object.
// Handles the three shapes a body can arrive in on Vercel: a Web Request, an already-parsed Node request, a raw stream.
async function readJsonBody(req, maxBytes) {
  const type = String(getHeader(req, "content-type") || "").toLowerCase();
  if (!type.startsWith("application/json")) {
    throw new ApiError(415, "content_type", "The request must be sent as JSON.");
  }
  const declared = Number(getHeader(req, "content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new ApiError(413, "too_big", "That request is too big.");
  }

  let raw = "";
  if (typeof req.text === "function") {
    raw = await req.text();
  } else {
    let preset;
    try {
      preset = req.body; // Vercel parses lazily and throws on invalid JSON: the sender's mistake, not ours
    } catch {
      throw new ApiError(400, "bad_json", "The request wasn't valid JSON.");
    }
    if (preset && typeof preset === "object" && !Buffer.isBuffer(preset)) {
      if (JSON.stringify(preset).length > maxBytes) throw new ApiError(413, "too_big", "That request is too big.");
      return assertPlainObject(preset);
    }
    if (typeof preset === "string") {
      raw = preset;
    } else if (Buffer.isBuffer(preset)) {
      raw = preset.toString("utf8");
    } else if (typeof req.on === "function") {
      raw = await new Promise((resolve, reject) => {
        const chunks = [];
        let size = 0;
        req.on("data", (chunk) => {
          size += chunk.length;
          if (size > maxBytes) {
            reject(new ApiError(413, "too_big", "That request is too big."));
            return;
          }
          chunks.push(chunk);
        });
        req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
        req.on("error", reject);
      });
    }
  }

  if (Buffer.byteLength(raw) > maxBytes) throw new ApiError(413, "too_big", "That request is too big.");
  if (!raw) throw new ApiError(400, "bad_json", "The request was empty.");
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new ApiError(400, "bad_json", "The request wasn't valid JSON.");
  }
  return assertPlainObject(parsed);
}

function assertPlainObject(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new ApiError(400, "bad_json", "The request wasn't valid JSON.");
  }
  return value;
}

// ---------------------------------------------------------------------------
// One wrapper for every endpoint: turns a thrown ApiError (or anything else) into a clean JSON answer.
// `onError` lets an endpoint translate its own kinds of failure first (return a result, or null to pass).
// Nothing but our own plain-English messages ever reaches the visitor; details go to the server log only.
// ---------------------------------------------------------------------------
function makeResponder(label, handle, onError) {
  return async function handler(req, res) {
    let result;
    try {
      result = await handle(req);
    } catch (error) {
      if (error instanceof ApiError) {
        result = jsonResponse(error.status, { ok: false, error: error.message, code: error.code, ...error.extra }, error.headers);
      } else {
        const mapped = onError ? onError(error) : null;
        if (mapped) {
          result = mapped;
        } else {
          console.error(`Unexpected ${label} error:`, error && error.message);
          result = jsonResponse(500, { ok: false, error: "Something went wrong on the server.", code: "server" });
        }
      }
    }
    if (res && typeof res.setHeader === "function") {
      sendNode(res, result);
      return;
    }
    return toWebResponse(result);
  };
}

module.exports = {
  ApiError,
  jsonResponse,
  sendNode,
  toWebResponse,
  getHeader,
  clientIp,
  checkOrigin,
  requireMethod,
  readJsonBody,
  makeResponder,
};
