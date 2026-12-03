// api/_lib/ratelimit.js
//
// A small "N requests per window" counter, kept in the memory of the running server instance.
//
// Honest limits of this approach: Vercel may run several instances at once and starts fresh ones from time to time, so
// the real ceiling is "per instance", not "per planet". That is still what it is needed for: stopping one person (or one
// script) from hammering the AI endpoint and burning the free AI quota, or from flooding the enquiry list. It costs no
// database reads or writes, which matters because a Firestore-based counter would itself be something a spammer could
// use up the free Firestore quota with.
//
// Visitors on the same mobile network can share one public address, so the numbers used by the endpoints are generous
// for real people and only bite on scripts.

"use strict";

function createLimiter({ windowMs, max, maxKeys = 5000 }) {
  const hits = new Map(); // key -> timestamps (ms) of the hits still inside the window

  function prune(now) {
    const cutoff = now - windowMs;
    for (const [key, stamps] of hits) {
      if (!stamps.length || stamps[stamps.length - 1] <= cutoff) hits.delete(key);
    }
    // Still too many distinct callers (an address-rotating script)? Forget the oldest ones first.
    while (hits.size > maxKeys) {
      const oldest = hits.keys().next().value;
      hits.delete(oldest);
    }
  }

  return {
    // Records one request for `key`. Returns { ok: true, remaining } or { ok: false, retryAfterSec }.
    hit(key, now = Date.now()) {
      const cutoff = now - windowMs;
      const stamps = (hits.get(key) || []).filter((t) => t > cutoff);
      if (stamps.length >= max) {
        hits.set(key, stamps);
        return { ok: false, retryAfterSec: Math.max(1, Math.ceil((stamps[0] + windowMs - now) / 1000)) };
      }
      stamps.push(now);
      hits.delete(key); // re-insert so the Map's order stays "least recently used first"
      hits.set(key, stamps);
      if (hits.size > maxKeys) prune(now);
      return { ok: true, remaining: max - stamps.length };
    },
    size: () => hits.size,
    clear: () => hits.clear(),
  };
}

// Checks several limiters in order and reports the first one that says no.
function checkAll(checks, key, now) {
  for (const limiter of checks) {
    const result = limiter.hit(key, now);
    if (!result.ok) return result;
  }
  return { ok: true };
}

module.exports = { createLimiter, checkAll };
