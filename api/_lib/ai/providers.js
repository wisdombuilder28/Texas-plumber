// api/_lib/ai/providers.js
//
// The list of AI providers api/chat.js can talk to, and the one switch that picks between them.
//
//   AI_PROVIDER   optional Vercel setting. Missing or "groq" means Groq (the initial provider).
//
// WHAT A PROVIDER IS: one file in this folder exporting
//     {
//       id: "groq",
//       isConfigured(env) -> boolean,
//       missing(env)      -> ["SETTING_NAME", ...],
//       complete(ctx, { system, messages, maxTokens, temperature, timeoutMs })
//                         -> Promise<{ text, finishReason, usage }>      (throws ProviderError, see errors.js)
//     }
// `text` must be the model's reply as a string that contains ONE JSON object (the shape is defined and checked in
// api/_lib/assistant.js, not here). The rest of the application never mentions Groq: it only knows this contract.
//
// ADDING GEMINI LATER (about one file, no change to the chat endpoint, the widget or the admin):
//   1. Create api/_lib/ai/gemini.js that follows the contract above (Google's generateContent REST API, key in
//      GEMINI_API_KEY, model in GEMINI_MODEL; translate `system` and `messages` into Gemini's format and ask for a JSON
//      reply; map its HTTP errors onto ProviderError kinds exactly like groq.js does).
//   2. Add it to REGISTRY below:   gemini: require("./gemini"),
//   3. In Vercel set AI_PROVIDER=gemini plus GEMINI_API_KEY and GEMINI_MODEL, then redeploy. Set it back to "groq" to switch back.

"use strict";

const REGISTRY = {
  groq: require("./groq"),
};

function selectProvider(env) {
  const id = String((env && env.AI_PROVIDER) || "groq").trim().toLowerCase();
  const provider = REGISTRY[id] || null;
  return {
    id,
    provider,
    problem: provider ? null : `AI_PROVIDER is "${id}", which isn't one of: ${Object.keys(REGISTRY).join(", ")}.`,
  };
}

module.exports = { selectProvider, REGISTRY };
