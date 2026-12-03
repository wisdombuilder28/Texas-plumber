// api/chat.js  —  POST /api/chat   (the AI receptionist)      GET /api/chat   (public widget settings)
//
// What it does, in order, for every message:
//   1. Same-site only (Origin check), JSON only, small bodies, per-visitor and overall rate limits.
//   2. Validates the conversation and REMOVES phone numbers, emails, links, street addresses and names from it
//      (api/_lib/safety.js). The AI provider only ever sees the cleaned copy.
//   3. Emergencies, "let me talk to a person", contact details typed into the chat and prompt-injection attempts get a
//      fixed, safe answer immediately, WITHOUT calling the AI (so they work even if the AI is down or rate-limited).
//   4. Everything else goes to the AI provider with the verified knowledge document and strict instructions.
//   5. The model's answer must be a valid JSON object; it is checked field by field, then the reply text passes the
//      output guard (no prices, guarantees, arrival times, invented credentials or areas, links, stray numbers).
//      A reply that fails is replaced by a fixed, safe one.
//   6. If the provider is rate-limited (free tier), down, slow or misconfigured, the visitor gets a clear message with
//      the phone / WhatsApp / "Send my details" options instead, and the server stops calling the provider for a short
//      cool-down so it doesn't make things worse.
//
// The model has no tools. It cannot read or write Firestore, send messages or run anything. Its output can only change
// the text the visitor reads (after the guard) and a few validated fields. Saving an enquiry is a separate endpoint
// (api/lead.js) that the visitor triggers themselves, with consent.
//
// Secrets: GROQ_API_KEY and GROQ_MODEL are read from the server's environment inside api/_lib/ai/groq.js and nowhere
// else. They are never sent to a browser, never logged and never put in an error message.

"use strict";

const { ApiError, jsonResponse, requireMethod, checkOrigin, clientIp, readJsonBody, makeResponder } = require("./_lib/http");
const { createLimiter, checkAll } = require("./_lib/ratelimit");
const { selectProvider } = require("./_lib/ai/providers");
const { ProviderError } = require("./_lib/ai/errors");
const safety = require("./_lib/safety");
const assistant = require("./_lib/assistant");
const knowledge = require("./_lib/knowledge");
const leads = require("./_lib/leads");

const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));

// Settings are read at request time (not at load time) so a Vercel environment change needs only a redeploy.
function providerStatus(env) {
  const picked = selectProvider(env);
  if (!picked.provider) return { ready: false, picked, why: picked.problem };
  if (!picked.provider.isConfigured(env)) return { ready: false, picked, why: `Missing: ${picked.provider.missing(env).join(", ")}` };
  return { ready: true, picked, why: null };
}

function degraded(status, code, message, answer, retryAfterSec) {
  const extra = { fallback: { reply: answer.reply, actions: answer.actions } };
  const headers = {};
  if (retryAfterSec) {
    extra.retryAfterSec = retryAfterSec;
    headers["Retry-After"] = String(retryAfterSec);
  }
  return new ApiError(status, code, message, extra, headers);
}

function makeHandler(deps = {}) {
  const ctx = {
    env: deps.env || process.env,
    fetch: deps.fetch || ((...args) => fetch(...args)),
    now: deps.now || (() => new Date()),
  };

  // Per-instance memory (see api/_lib/ratelimit.js for what that means in practice).
  const perMinute = createLimiter({ windowMs: 60 * 1000, max: 10 });
  const perHour = createLimiter({ windowMs: 60 * 60 * 1000, max: 90 });
  const overall = createLimiter({ windowMs: 60 * 1000, max: 60 });
  const circuit = { cooldownUntil: 0, failures: 0 };

  function publicSettings() {
    const status = providerStatus(ctx.env);
    return {
      ok: true,
      aiReady: status.ready,
      ...knowledge.publicConfig(),
      consent: { version: leads.CONSENT_VERSION, text: leads.CONSENT_TEXT },
      limits: { maxMessageChars: assistant.LIMITS.maxUserChars },
    };
  }

  // The provider failed: remember it (so the next few requests don't pile on), and tell the visitor plainly.
  function providerFailure(error, nowMs) {
    const kind = error instanceof ProviderError ? error.kind : "unavailable";
    if (kind === "rate_limited") {
      const wait = clamp(error.retryAfterSec || 30, 5, 120);
      circuit.cooldownUntil = nowMs + wait * 1000;
      console.warn(`[chat] provider rate limit; pausing AI calls for ${wait}s`);
      return degraded(503, "ai_busy", "The assistant is busy right now. Please try again in a moment.", safety.busyAnswer(), wait);
    }
    if (kind === "timeout" || kind === "unavailable") {
      circuit.failures += 1;
      const wait = Math.min(60, 5 * 2 ** (circuit.failures - 1));
      circuit.cooldownUntil = nowMs + wait * 1000;
      console.warn(`[chat] provider ${kind}; pausing AI calls for ${wait}s`);
      return degraded(503, "ai_unavailable", "The assistant isn't available right now.", safety.downAnswer(), wait);
    }
    // not_configured, auth, bad_model, bad_request or anything unexpected: a setup problem only the owner can fix.
    const wait = 120;
    circuit.cooldownUntil = nowMs + wait * 1000;
    console.error(`[chat] provider setup problem (${kind}${error && error.status ? ` HTTP ${error.status}` : ""}): ${error && error.message}`);
    return degraded(503, kind === "not_configured" ? "ai_not_configured" : "ai_unavailable", "The assistant isn't available right now.", safety.downAnswer(), wait);
  }

  async function handle(req) {
    const method = requireMethod(req, ["GET", "POST"]);
    if (method === "GET") return jsonResponse(200, publicSettings());

    checkOrigin(req);
    const nowMs = ctx.now().getTime();

    const own = checkAll([perMinute, perHour], clientIp(req), nowMs);
    if (!own.ok) {
      throw new ApiError(429, "rate_limited", "You're sending messages very quickly. Please wait a moment and try again.", { retryAfterSec: own.retryAfterSec }, { "Retry-After": String(own.retryAfterSec) });
    }
    const all = overall.hit("all", nowMs);
    if (!all.ok) {
      throw degraded(503, "ai_busy", "The assistant is busy right now. Please try again in a moment.", safety.busyAnswer(), all.retryAfterSec);
    }

    const body = await readJsonBody(req, assistant.LIMITS.maxBodyBytes);
    const conversation = assistant.validateChatBody(body);
    const plan = assistant.planTurn(conversation);

    let result;
    if (plan.shortcut) {
      result = { answer: plan.shortcut, meta: {} };
    } else {
      const status = providerStatus(ctx.env);
      if (!status.ready) {
        console.error(`[chat] AI is not configured. ${status.why}`);
        throw degraded(503, "ai_not_configured", "The assistant isn't available right now.", safety.downAnswer(), 0);
      }
      if (nowMs < circuit.cooldownUntil) {
        const wait = Math.max(1, Math.ceil((circuit.cooldownUntil - nowMs) / 1000));
        throw degraded(503, "ai_busy", "The assistant is busy right now. Please try again in a moment.", safety.busyAnswer(), wait);
      }
      const started = Date.now();
      try {
        result = await assistant.answerWithModel({
          ctx: { env: ctx.env, fetch: ctx.fetch },
          provider: status.picked.provider,
          conversation,
          plan,
        });
      } catch (error) {
        throw providerFailure(error, nowMs);
      }
      circuit.failures = 0;
      const usage = result.meta.usage || {};
      console.log(
        `[chat] ok source=${result.answer.source}${result.meta.blocked ? ` blocked=${result.meta.blocked}` : ""} ` +
          `tokens=${usage.promptTokens || 0}+${usage.completionTokens || 0} ms=${Date.now() - started}`
      );
    }

    const a = result.answer;
    return jsonResponse(200, {
      ok: true,
      reply: a.reply,
      urgent: a.urgent,
      actions: a.actions,
      collected: a.collected,
      ready: a.ready,
      piiRemoved: a.piiRemoved,
      source: a.source,
    });
  }

  return makeResponder("chat", handle);
}

const handler = makeHandler();
handler.makeHandler = makeHandler;
handler._internals = { providerStatus, degraded };

module.exports = handler;
