// api/_lib/ai/errors.js
//
// The one kind of error every AI provider adapter throws, so api/chat.js can treat Groq, Gemini or anything added later
// in exactly the same way.
//
// kind:
//   "not_configured"    the provider's key or model setting is missing (a setup problem, not the visitor's)
//   "auth"              the provider refused our key (wrong, revoked or out of permission)
//   "bad_model"         the provider doesn't know the model id that was set
//   "rate_limited"      the provider said "too many requests" (free-tier limit). retryAfterSec says when to try again
//   "unavailable"       the provider is down, overloaded or unreachable
//   "timeout"           the provider took too long
//   "bad_request"       the provider rejected our request as malformed (a bug on our side)
//   "invalid_response"  the provider answered, but not with usable JSON (or it was cut off)

"use strict";

class ProviderError extends Error {
  constructor(kind, message, extra) {
    super(message || kind);
    this.name = "ProviderError";
    this.kind = kind;
    this.status = (extra && extra.status) || 0;
    this.retryAfterSec = (extra && extra.retryAfterSec) || 0;
  }
}

module.exports = { ProviderError };
