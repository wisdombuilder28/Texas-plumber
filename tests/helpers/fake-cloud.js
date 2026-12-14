// tests/helpers/fake-cloud.js
//
// A stand-in for every outside service the new endpoints talk to, so the tests need no network and no real secrets:
//   - Google sign-in for the service account (token endpoint)           - Firebase's public signing certificates
//   - Firestore over REST (get, commit with preconditions/transforms, runQuery) kept in memory
//   - Groq's chat completions endpoint, scripted by each test
// It also records every call, so tests can check what was sent where (for example that no phone number ever reaches "Groq").
//
// Nothing here is a real key: the RSA keys are generated fresh for each run.

"use strict";

const crypto = require("crypto");
const { Readable } = require("stream");

const PROJECT_ID = "nd-flow-test";
const GROQ_URL = "https://api.groq.com/openai/v1/chat/completions";

function b64url(input) {
  return Buffer.from(input).toString("base64").replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
}

function rsaPair() {
  return crypto.generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
}

function jsonRes(status, body, headers) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...(headers || {}) } });
}

function googleError(status, googleStatus, message) {
  return jsonRes(status, { error: { code: status, status: googleStatus, message: message || googleStatus } });
}

function makeFakeCloud(options = {}) {
  const sa = rsaPair(); // the service account's key pair
  const firebaseKey = rsaPair(); // what Firebase signs login tokens with
  const strangerKey = rsaPair(); // an attacker's key: tokens signed with it must be refused
  const kid = "test-kid-1";
  const state = {
    now: () => new Date(),
    tokenRequests: 0,
    certRequests: 0,
    docs: new Map(), // "enquiries/enq_x" -> { fields, createTime, updateTime }
    calls: [], // every request: { url, method, headers, body }
    groqCalls: [],
    groq: () => groqOk({ reply: "Hello! What plumbing problem can I help you with?" }),
    failures: {
      certs: false, // true: Firebase certificates can't be fetched
      adminLookup: false, // true: reading admins/{uid} fails
      commit: null, // { status, googleStatus } to make the next commits fail
      query: null,
      deleteStyle: "NOT_FOUND", // how a missing document is reported: "NOT_FOUND" | "FAILED_PRECONDITION"
    },
    tick: 0,
  };

  const serviceAccountJson = JSON.stringify({
    type: "service_account",
    project_id: PROJECT_ID,
    client_email: `svc@${PROJECT_ID}.iam.gserviceaccount.com`,
    private_key: sa.privateKey,
  });

  function stamp() {
    // Microsecond precision, like Firestore, so the paging cursor tests are realistic.
    state.tick += 1;
    const iso = state.now().toISOString().replace("Z", "");
    return `${iso}${String(state.tick % 1000).padStart(3, "0")}Z`;
  }

  function pathOf(name) {
    return String(name).split("/documents/")[1];
  }

  function docResponse(path, doc) {
    return {
      name: `projects/${PROJECT_ID}/databases/(default)/documents/${path}`,
      fields: doc.fields,
      createTime: doc.createTime,
      updateTime: doc.updateTime,
    };
  }

  function commit(writes) {
    // The document a write is about. A "transform" write (used for "add 1 to a counter") has no `update` part: it names its document.
    const targetOf = (w) => pathOf(w.update ? w.update.name : w.delete ? w.delete : w.transform ? w.transform.document : "");
    // all-or-nothing: check every precondition first
    for (const w of writes) {
      const path = targetOf(w);
      const existing = state.docs.get(path);
      const pre = w.currentDocument;
      if (pre && pre.exists === false && existing) return googleError(409, "ALREADY_EXISTS", `Document already exists: ${path}`);
      if (pre && pre.exists === true && !existing) {
        return state.failures.deleteStyle === "FAILED_PRECONDITION"
          ? googleError(400, "FAILED_PRECONDITION", "Precondition failed")
          : googleError(404, "NOT_FOUND", `No document to update: ${path}`);
      }
    }
    const writeResults = [];
    for (const w of writes) {
      const now = stamp();
      let result = {};
      if (w.update) {
        const path = pathOf(w.update.name);
        const existing = state.docs.get(path);
        let fields;
        if (w.updateMask) {
          fields = { ...(existing ? existing.fields : {}) };
          for (const key of w.updateMask.fieldPaths) {
            if (Object.prototype.hasOwnProperty.call(w.update.fields || {}, key)) fields[key] = w.update.fields[key];
            else delete fields[key];
          }
        } else {
          fields = { ...(w.update.fields || {}) };
        }
        for (const t of w.updateTransforms || []) {
          if (t.setToServerValue === "REQUEST_TIME") fields[t.fieldPath] = { timestampValue: now };
        }
        state.docs.set(path, { fields, createTime: existing ? existing.createTime : now, updateTime: now });
      } else if (w.delete) {
        state.docs.delete(pathOf(w.delete));
      } else if (w.transform) {
        // Firestore applies an increment itself and reports the new value of each transformed field.
        const path = pathOf(w.transform.document);
        const existing = state.docs.get(path);
        const fields = { ...(existing ? existing.fields : {}) };
        const transformResults = [];
        for (const t of w.transform.fieldTransforms || []) {
          if (t.increment) {
            const current = fields[t.fieldPath] && fields[t.fieldPath].integerValue != null ? Number(fields[t.fieldPath].integerValue) : 0;
            fields[t.fieldPath] = { integerValue: String(current + Number(t.increment.integerValue)) };
            transformResults.push(fields[t.fieldPath]);
          }
        }
        state.docs.set(path, { fields, createTime: existing ? existing.createTime : now, updateTime: now });
        result = { transformResults };
      }
      writeResults.push(result);
    }
    return jsonRes(200, { writeResults, commitTime: stamp() });
  }

  function runQuery(query) {
    const collection = query.from[0].collectionId;
    let rows = [...state.docs.entries()]
      .filter(([path]) => path.startsWith(`${collection}/`) && path.split("/").length === 2)
      .map(([path, doc]) => ({ path, doc }));
    const orderField = query.orderBy[0].field.fieldPath;
    const desc = query.orderBy[0].direction === "DESCENDING";
    const key = (row) => (row.doc.fields[orderField] || {}).timestampValue || "";
    rows.sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0) * (desc ? -1 : 1));
    if (query.startAt) {
      const cursor = query.startAt.values[0].timestampValue;
      rows = rows.filter((row) => (desc ? key(row) < cursor : key(row) > cursor) || (query.startAt.before && key(row) === cursor));
    }
    if (query.limit) rows = rows.slice(0, query.limit);
    const out = rows.map((row) => ({ document: docResponse(row.path, row.doc), readTime: stamp() }));
    return jsonRes(200, out.length ? out : [{ readTime: stamp() }]);
  }

  async function fetchImpl(url, init = {}) {
    const method = String(init.method || "GET").toUpperCase();
    const headers = {};
    for (const [k, v] of Object.entries(init.headers || {})) headers[k.toLowerCase()] = v;
    let body = init.body;
    if (body instanceof URLSearchParams) body = body.toString();
    state.calls.push({ url: String(url), method, headers, body });

    // ---- Google sign-in for the service account
    if (url === "https://oauth2.googleapis.com/token") {
      state.tokenRequests += 1;
      const params = new URLSearchParams(String(body));
      const assertion = String(params.get("assertion") || "");
      const [h, p, sig] = assertion.split(".");
      const ok = crypto.createVerify("RSA-SHA256").update(`${h}.${p}`).verify(sa.publicKey, sig, "base64url");
      const payload = ok ? JSON.parse(Buffer.from(p, "base64url").toString("utf8")) : {};
      if (!ok || payload.iss !== `svc@${PROJECT_ID}.iam.gserviceaccount.com` || !String(payload.scope).includes("datastore")) {
        return jsonRes(400, { error: "invalid_grant", error_description: "bad assertion" });
      }
      return jsonRes(200, { access_token: "fake-access-token", expires_in: 3600, token_type: "Bearer" });
    }

    // ---- Firebase's public certificates
    if (String(url).includes("securetoken@system.gserviceaccount.com")) {
      state.certRequests += 1;
      if (state.failures.certs) return jsonRes(503, { error: "down" });
      return jsonRes(200, { [kid]: firebaseKey.publicKey }, { "cache-control": "public, max-age=19000" });
    }

    // ---- Groq
    if (url === GROQ_URL) {
      const parsed = JSON.parse(String(body));
      state.groqCalls.push({ headers, body: parsed, raw: String(body) });
      return state.groq(parsed, headers, state.groqCalls.length);
    }

    // ---- Firestore
    if (String(url).startsWith("https://firestore.googleapis.com/v1/")) {
      if (headers.authorization !== "Bearer fake-access-token") return googleError(401, "UNAUTHENTICATED", "bad token");
      const rest = String(url).slice("https://firestore.googleapis.com/v1/".length);
      const prefix = `projects/${PROJECT_ID}/databases/(default)/documents`;
      if (!rest.startsWith(prefix)) return googleError(404, "NOT_FOUND", "wrong project");
      const tail = rest.slice(prefix.length);
      if (method === "POST" && tail === ":commit") {
        if (state.failures.commit) return googleError(state.failures.commit.status, state.failures.commit.googleStatus);
        return commit(JSON.parse(String(body)).writes);
      }
      if (method === "POST" && tail === ":runQuery") {
        if (state.failures.query) return googleError(state.failures.query.status, state.failures.query.googleStatus);
        return runQuery(JSON.parse(String(body)).structuredQuery);
      }
      if (method === "GET" && tail.startsWith("/")) {
        const path = tail.slice(1).split("/").map(decodeURIComponent).join("/");
        if (state.failures.adminLookup && path.startsWith("admins/")) return googleError(500, "INTERNAL", "boom");
        const doc = state.docs.get(path);
        return doc ? jsonRes(200, docResponse(path, doc)) : googleError(404, "NOT_FOUND", "not found");
      }
    }
    throw new Error(`fake-cloud: unexpected request ${method} ${url}`);
  }

  // A Firebase-style login token, signed by Firebase's (fake) key unless told otherwise.
  function makeIdToken(opts = {}) {
    const now = Math.floor(state.now().getTime() / 1000);
    const header = { alg: opts.alg || "RS256", kid: opts.kid || kid, typ: "JWT" };
    const payload = {
      iss: opts.iss || `https://securetoken.google.com/${PROJECT_ID}`,
      aud: opts.aud || PROJECT_ID,
      auth_time: now - 10,
      user_id: opts.uid || "admin-1",
      sub: opts.uid || "admin-1",
      iat: now - 10,
      exp: opts.exp !== undefined ? opts.exp : now + 3600,
      firebase: { sign_in_provider: opts.provider || "password", identities: {} },
    };
    const data = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(payload))}`;
    const signature = crypto.createSign("RSA-SHA256").update(data).sign(opts.stranger ? strangerKey.privateKey : firebaseKey.privateKey, "base64url");
    return `${data}.${signature}`;
  }

  function seedAdmin(uid) {
    const now = stamp();
    state.docs.set(`admins/${uid}`, { fields: { email: { stringValue: `${uid}@example.com` } }, createTime: now, updateTime: now });
  }

  // The settings a deployed project would have.
  function env(extra) {
    return {
      FIREBASE_SERVICE_ACCOUNT_JSON: serviceAccountJson,
      GROQ_API_KEY: "gsk_FAKETESTONLYNOTAREALKEY0000000",
      GROQ_MODEL: "openai/gpt-oss-20b",
      ...(extra || {}),
    };
  }

  return {
    PROJECT_ID,
    GROQ_API_KEY: "gsk_FAKETESTONLYNOTAREALKEY0000000",
    fetch: fetchImpl,
    state,
    env,
    makeIdToken,
    seedAdmin,
    serviceAccountJson,
  };
}

// ---- scripted Groq answers ---------------------------------------------------
function groqOk(modelJson, usage) {
  const content = typeof modelJson === "string" ? modelJson : JSON.stringify(modelJson);
  return jsonRes(200, {
    choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
    usage: usage || { prompt_tokens: 1500, completion_tokens: 80 },
  });
}

function groqError(status, code, message, headers) {
  return jsonRes(status, { error: { message: message || code, type: "error", code } }, headers);
}

// ---- calling a handler the way Vercel does ------------------------------------
// Vercel hands Node functions (req, res). `body` is delivered already parsed (as Vercel does for JSON); `raw` is delivered as a stream.
function nodeRequest(spec = {}) {
  const host = spec.host || "nd-flow-plumbing.vercel.app";
  const method = spec.method || "POST";
  const headers = { host, "x-forwarded-for": spec.ip || "203.0.113.7" };
  if (method !== "GET" && method !== "HEAD") headers.origin = spec.origin === undefined ? `https://${host}` : spec.origin;
  if (spec.origin === null) delete headers.origin;
  const hasBody = spec.body !== undefined || spec.raw !== undefined;
  if (hasBody) headers["content-type"] = spec.contentType || "application/json";
  if (spec.token) headers.authorization = `Bearer ${spec.token}`;
  Object.assign(headers, spec.headers || {});

  let req;
  if (spec.raw !== undefined) {
    req = Readable.from([Buffer.from(String(spec.raw))]);
  } else {
    req = new Readable({ read() {} });
    req.push(null);
    if (spec.body !== undefined) req.body = spec.body;
  }
  req.method = method;
  req.url = spec.url || "/api/chat";
  req.headers = headers;
  req.socket = { remoteAddress: spec.ip || "203.0.113.7" };
  return req;
}

async function invoke(handler, spec) {
  const req = nodeRequest(spec);
  const res = {
    statusCode: 200,
    headers: {},
    setHeader(key, value) {
      this.headers[key.toLowerCase()] = value;
    },
    end(chunk) {
      this.bodyText = chunk;
    },
  };
  await handler(req, res);
  let json = null;
  try {
    json = JSON.parse(res.bodyText);
  } catch {
    /* not JSON */
  }
  return { status: res.statusCode, headers: res.headers, json, text: res.bodyText };
}

// Captures console output while `fn` runs, so tests can prove nothing sensitive was logged.
async function captureConsole(fn) {
  const lines = [];
  const original = { log: console.log, warn: console.warn, error: console.error };
  for (const level of ["log", "warn", "error"]) console[level] = (...args) => lines.push(args.map(String).join(" "));
  try {
    const result = await fn();
    return { result, lines };
  } finally {
    Object.assign(console, original);
  }
}

module.exports = { makeFakeCloud, groqOk, groqError, jsonRes, nodeRequest, invoke, captureConsole, PROJECT_ID, GROQ_URL };
