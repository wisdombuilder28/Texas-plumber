// api/_lib/ai/groq.js
//
// Groq adapter. Groq's API is OpenAI-compatible: POST https://api.groq.com/openai/v1/chat/completions.
// Native `fetch` only, no SDK.
//
// Settings (Vercel environment variables, read here and nowhere else, never sent to a browser):
//   GROQ_API_KEY   the secret key from console.groq.com
//   GROQ_MODEL     the model id, e.g. openai/gpt-oss-20b. It is NOT hard-coded, so a model Groq retires can be
//                  swapped in Vercel without touching code.
//
// The adapter's contract (shared by every provider, see providers.js):
//   id                          "groq"
//   isConfigured(env)           true when the settings above exist
//   missing(env)                names of the settings that are missing
//   complete(ctx, request)      -> { text, finishReason, usage }   or throws ProviderError (see errors.js)
//     ctx      { env, fetch }
//     request  { system, messages: [{role, content}], maxTokens, temperature, timeoutMs }
//
// It asks Groq for "JSON mode" (response_format json_object), which every Groq model supports. JSON mode only
// guarantees JSON syntax; api/_lib/assistant.js checks the actual shape of what comes back.

"use strict";

const { ProviderError } = require("./errors");

const ENDPOINT = "https://api.groq.com/openai/v1/chat/completions";

const clean = (value) => String(value == null ? "" : value).trim();

function isConfigured(env) {
  return Boolean(clean(env.GROQ_API_KEY) && clean(env.GROQ_MODEL));
}

function missing(env) {
  return ["GROQ_API_KEY", "GROQ_MODEL"].filter((name) => !clean(env[name]));
}

// Groq's "gpt-oss" models think before answering and the thinking counts against the output-token cap. For a short chat
// reply, light thinking is plenty, and hiding it keeps the answer small. Other models are sent nothing extra, so a model
// id swapped in later can't be rejected for a setting it doesn't know. If Groq ever refuses these two settings we retry
// once without them (see complete()).
const THINKS = /(^|\/)gpt-oss/i;

function buildBody(model, request, withReasoningTweaks) {
  const body = {
    model,
    messages: [{ role: "system", content: request.system }, ...request.messages],
    temperature: request.temperature,
    max_completion_tokens: request.maxTokens,
    response_format: { type: "json_object" },
    stream: false,
  };
  if (withReasoningTweaks) {
    body.reasoning_effort = "low";
    body.include_reasoning = false;
  }
  return body;
}

// Never let the key, or anything shaped like one, into a log line or an error message.
function redact(text, key) {
  let out = String(text || "");
  if (key) out = out.split(key).join("[key]");
  return out.replace(/gsk_[A-Za-z0-9]{8,}/g, "[key]").slice(0, 200);
}

// "7.66s", "2m59.56s", "1h2m3s", "250ms"  ->  whole seconds (rounded up)
function parseDurationSeconds(text) {
  const s = clean(text);
  if (!s) return 0;
  if (/^\d+(\.\d+)?$/.test(s)) return Math.ceil(Number(s));
  let total = 0;
  let matched = false;
  const re = /(\d+(?:\.\d+)?)(ms|h|m|s)/g;
  let m;
  while ((m = re.exec(s))) {
    matched = true;
    const n = Number(m[1]);
    total += m[2] === "h" ? n * 3600 : m[2] === "m" ? n * 60 : m[2] === "s" ? n : n / 1000;
  }
  return matched ? Math.ceil(total) : 0;
}

function retryAfterFrom(res) {
  const header = (name) => (res.headers && typeof res.headers.get === "function" ? res.headers.get(name) : "") || "";
  const direct = parseDurationSeconds(header("retry-after"));
  if (direct) return direct;
  const reset = Math.max(parseDurationSeconds(header("x-ratelimit-reset-requests")), parseDurationSeconds(header("x-ratelimit-reset-tokens")));
  return reset || 30;
}

async function failureFrom(res, key) {
  const data = await res.json().catch(() => ({}));
  const err = (data && data.error) || {};
  const code = clean(err.code);
  const message = redact(err.message, key);
  const status = res.status;
  const info = { status };

  if (status === 401 || status === 403) return new ProviderError("auth", `Groq refused the API key (HTTP ${status}).`, info);
  if (status === 404 || code === "model_not_found") return new ProviderError("bad_model", "Groq doesn't know that model id. Check GROQ_MODEL.", info);
  if (status === 429) return new ProviderError("rate_limited", "Groq rate limit reached.", { ...info, retryAfterSec: retryAfterFrom(res) });
  if (status === 408) return new ProviderError("timeout", "Groq timed out.", info);
  if (status >= 500) return new ProviderError("unavailable", `Groq is unavailable (HTTP ${status}).`, info);
  if (status === 400) {
    // In JSON mode Groq answers 400 "json_validate_failed" when the model's own output wasn't valid JSON: the model's slip,
    // not a bad request, so it is treated as a bad answer (the caller may try once more).
    if (code === "json_validate_failed" || /failed to generate json|json_validate/i.test(message)) {
      return new ProviderError("invalid_response", "The model didn't produce valid JSON.", info);
    }
    const error = new ProviderError("bad_request", `Groq rejected the request (HTTP 400): ${message}`, info);
    error.mentionsReasoning = /reasoning/i.test(message);
    return error;
  }
  return new ProviderError("bad_request", `Groq answered HTTP ${status}.`, info);
}

// Some models print their private thinking inside <think> tags. It must never reach the visitor or the JSON parser.
function stripThinking(text) {
  return String(text || "").replace(/<think>[\s\S]*?<\/think>/gi, "").trim();
}

async function attempt(ctx, key, model, request, withReasoningTweaks) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), request.timeoutMs || 20000);
  try {
    let res;
    try {
      res = await ctx.fetch(ENDPOINT, {
        method: "POST",
        headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
        body: JSON.stringify(buildBody(model, request, withReasoningTweaks)),
        signal: controller.signal,
      });
    } catch (error) {
      if (error && error.name === "AbortError") throw new ProviderError("timeout", "Groq took too long to answer.");
      throw new ProviderError("unavailable", "Could not reach Groq.");
    }
    if (!res.ok) throw await failureFrom(res, key);

    let data;
    try {
      data = await res.json();
    } catch (error) {
      if (error && error.name === "AbortError") throw new ProviderError("timeout", "Groq took too long to answer.");
      throw new ProviderError("invalid_response", "Groq's answer couldn't be read.");
    }
    const choice = data && Array.isArray(data.choices) ? data.choices[0] : null;
    const content = choice && choice.message && typeof choice.message.content === "string" ? choice.message.content : "";
    const text = stripThinking(content);
    if (!text) throw new ProviderError("invalid_response", "Groq's answer was empty.");
    const usage = (data && data.usage) || {};
    return {
      text,
      finishReason: (choice && choice.finish_reason) || "",
      usage: { promptTokens: Number(usage.prompt_tokens) || 0, completionTokens: Number(usage.completion_tokens) || 0 },
    };
  } finally {
    clearTimeout(timer);
  }
}

async function complete(ctx, request) {
  const key = clean(ctx.env.GROQ_API_KEY);
  const model = clean(ctx.env.GROQ_MODEL);
  if (!key || !model) throw new ProviderError("not_configured", `Missing: ${missing(ctx.env).join(", ")}`);

  const tweaks = THINKS.test(model);
  try {
    return await attempt(ctx, key, model, request, tweaks);
  } catch (error) {
    if (tweaks && error instanceof ProviderError && error.kind === "bad_request" && error.mentionsReasoning) {
      return attempt(ctx, key, model, request, false);
    }
    throw error;
  }
}

module.exports = {
  id: "groq",
  isConfigured,
  missing,
  complete,
  _internals: { buildBody, parseDurationSeconds, stripThinking, redact, ENDPOINT },
};
