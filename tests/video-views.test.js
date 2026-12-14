// tests/video-views.test.js
//
// The rule for the public "Views" number on the Recent Work: Videos page, tested against api/engagement.js with a fake
// "cloud" (an in-memory Firestore, fake Google sign-in, fake Firebase login tokens). No network, no real keys.
//
//   A visitor is counted ONCE per video, for good. Watching the same video again tomorrow, next week or next year adds
//   nothing. (It used to be once per 24 hours, which made the number climb every day the same person came back.)
//
// The browser half of the rule (video-engagement-live.js) is tested in tests/video-views-client.test.js.
// Run:  npm run test:views

"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const engagementApi = require("../api/engagement");
const { makeFakeCloud, invoke, captureConsole } = require("./helpers/fake-cloud");

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const T0 = Date.parse("2026-12-01T10:00:00.000Z");
const VIDEO = "vid_kitchen01";
const OTHER_VIDEO = "vid_bathroom2";

function setup() {
  const cloud = makeFakeCloud();
  const clock = { t: T0 };
  const now = () => new Date(clock.t);
  cloud.state.now = now;
  const handler = engagementApi.makeHandler({ env: cloud.env(), fetch: cloud.fetch, now, sleep: async () => {} });
  for (const id of [VIDEO, OTHER_VIDEO]) {
    cloud.state.docs.set(`videos/${id}`, {
      fields: { title: { stringValue: `Video ${id}` }, key: { stringValue: `videos/${id}.mp4` } },
      createTime: new Date(T0 - 30 * DAY).toISOString(),
      updateTime: new Date(T0 - 30 * DAY).toISOString(),
    });
  }
  return { cloud, clock, handler };
}

// One watch report, the way the page sends it: signed in as `uid`, with a login token minted at the CURRENT time.
const watch = (s, uid, videoId = VIDEO, extra = {}) =>
  invoke(s.handler, {
    url: "/api/engagement",
    body: { action: "view", videoId },
    token: extra.token === undefined ? s.cloud.makeIdToken({ uid, provider: "anonymous" }) : extra.token,
    ip: extra.ip,
  });

const doc = (s, path) => s.cloud.state.docs.get(path);
const total = (s, videoId = VIDEO) => {
  const d = doc(s, `videos/${videoId}`);
  return d && d.fields.viewCount ? Number(d.fields.viewCount.integerValue) : 0;
};
const record = (s, uid, videoId = VIDEO) => doc(s, `videos/${videoId}/views/${uid}`);

// ===========================================================================
// The rule
// ===========================================================================
test("a visitor's first watch counts: the total goes up and the visitor's record is saved", async () => {
  const s = setup();
  const r = await watch(s, "visitor-A");
  assert.equal(r.status, 200);
  assert.equal(r.json.ok, true);
  assert.equal(r.json.counted, true);
  assert.equal(r.json.viewCount, 1);
  assert.equal(total(s), 1);
  const rec = record(s, "visitor-A");
  assert.ok(rec, "the visitor's record must exist");
  assert.equal(rec.fields.count.integerValue, "1");
  assert.equal(rec.fields.firstViewedAt.timestampValue, new Date(T0).toISOString());
  // The video's own fields are untouched by the +1.
  assert.equal(doc(s, `videos/${VIDEO}`).fields.title.stringValue, `Video ${VIDEO}`);
  assert.equal(doc(s, `videos/${VIDEO}`).fields.key.stringValue, `videos/${VIDEO}.mp4`);
});

test("the total continues from the number already there", async () => {
  const s = setup();
  doc(s, `videos/${VIDEO}`).fields.viewCount = { integerValue: "41" };
  const r = await watch(s, "visitor-A");
  assert.equal(r.json.counted, true);
  assert.equal(r.json.viewCount, 42);
  assert.equal(total(s), 42);
});

test("THE BUG: the same visitor coming back later (next day, a week, a year) is never counted again", async () => {
  const s = setup();
  const first = await watch(s, "visitor-A");
  assert.equal(first.json.counted, true);

  // From a minute later to more than a year later. 24 hours is the old rule's boundary, so it is probed on both sides.
  const later = [MINUTE, 23 * HOUR + 59 * MINUTE, DAY, DAY + 1, 2 * DAY, 3 * DAY, 7 * DAY, 30 * DAY, 90 * DAY, 400 * DAY];
  for (const offset of later) {
    s.clock.t = T0 + offset;
    const again = await watch(s, "visitor-A");
    assert.equal(again.status, 200, `status after ${offset} ms`);
    assert.equal(again.json.ok, true);
    assert.equal(again.json.counted, false, `must NOT count again ${offset} ms later`);
    assert.equal(again.json.reason, "already_counted");
    assert.equal(again.json.viewCount, null);
    assert.ok(!("nextEligibleAt" in again.json), "there is no 'next time it counts' any more");
    assert.equal(total(s), 1, `the total must still be 1 after ${offset} ms`);
  }
  // The visitor's record is exactly what the first watch wrote.
  const rec = record(s, "visitor-A");
  assert.equal(rec.fields.count.integerValue, "1");
  assert.equal(rec.fields.lastViewedAt.timestampValue, new Date(T0).toISOString());
});

test("watching every single day for a month adds exactly one view", async () => {
  const s = setup();
  for (let day = 0; day < 31; day += 1) {
    s.clock.t = T0 + day * DAY;
    const r = await watch(s, "visitor-A");
    assert.equal(r.json.counted, day === 0, `day ${day}`);
  }
  assert.equal(total(s), 1);
});

test("a visitor who was counted before this rule (an old record, even one with several counts) is never counted again", async () => {
  const s = setup();
  doc(s, `videos/${VIDEO}`).fields.viewCount = { integerValue: "7" };
  const stamp = (t) => ({ timestampValue: new Date(t).toISOString() });
  s.cloud.state.docs.set(`videos/${VIDEO}/views/old-visitor`, {
    fields: { count: { integerValue: "3" }, firstViewedAt: stamp(T0 - 40 * DAY), lastViewedAt: stamp(T0 - 2 * DAY) },
    createTime: new Date(T0 - 40 * DAY).toISOString(),
    updateTime: new Date(T0 - 2 * DAY).toISOString(),
  });
  const r = await watch(s, "old-visitor");
  assert.equal(r.json.counted, false);
  assert.equal(r.json.reason, "already_counted");
  assert.equal(total(s), 7, "the total must not move");
  assert.equal(record(s, "old-visitor").fields.count.integerValue, "3", "the old record is left exactly as it was");
});

test("different visitors each count once, so the total is the number of different people", async () => {
  const s = setup();
  for (const uid of ["visitor-A", "visitor-B", "visitor-C"]) {
    assert.equal((await watch(s, uid)).json.counted, true, `${uid} first time`);
  }
  for (const uid of ["visitor-A", "visitor-B", "visitor-C"]) {
    s.clock.t += 2 * DAY;
    assert.equal((await watch(s, uid)).json.counted, false, `${uid} second time`);
  }
  assert.equal(total(s), 3);
});

test("the same visitor counts once on EACH video, and no more than once on any", async () => {
  const s = setup();
  assert.equal((await watch(s, "visitor-A", VIDEO)).json.counted, true);
  assert.equal((await watch(s, "visitor-A", OTHER_VIDEO)).json.counted, true);
  s.clock.t += 5 * DAY;
  assert.equal((await watch(s, "visitor-A", VIDEO)).json.counted, false);
  assert.equal((await watch(s, "visitor-A", OTHER_VIDEO)).json.counted, false);
  assert.equal(total(s, VIDEO), 1);
  assert.equal(total(s, OTHER_VIDEO), 1);
});

test("the owner logged in to the admin page is just another visitor: counted once, not once a day", async () => {
  const s = setup();
  const asAdmin = (extra) => watch(s, "admin-1", VIDEO, { token: s.cloud.makeIdToken({ uid: "admin-1", provider: "password" }), ...extra });
  assert.equal((await asAdmin()).json.counted, true);
  s.clock.t += 3 * DAY;
  assert.equal((await asAdmin()).json.counted, false);
  assert.equal(total(s), 1);
});

test("KNOWN LIMIT: the server can only tell visitors apart by their login, so a brand-new login is a brand-new visitor", async () => {
  // This is why the browser keeps its own note of the videos it was counted for (see tests/video-views-client.test.js): a
  // browser's anonymous login is replaced when the owner logs out of the admin page, or when site data is cleared.
  const s = setup();
  assert.equal((await watch(s, "anon-login-1")).json.counted, true);
  s.clock.t += DAY;
  assert.equal((await watch(s, "anon-login-2")).json.counted, true);
  assert.equal(total(s), 2);
});

// ===========================================================================
// Two requests at once, failures, bad input
// ===========================================================================
test("two or more requests from the same visitor at the same moment (double tap, two tabs) count exactly once", async () => {
  const s = setup();
  const results = await Promise.all([1, 2, 3, 4, 5].map(() => watch(s, "visitor-A")));
  assert.ok(results.every((r) => r.status === 200 && r.json.ok === true), JSON.stringify(results.map((r) => [r.status, r.json])));
  assert.equal(results.filter((r) => r.json.counted).length, 1, "exactly one request may count");
  assert.equal(results.filter((r) => !r.json.counted && r.json.reason === "already_counted").length, 4);
  assert.equal(total(s), 1);
  assert.equal(record(s, "visitor-A").fields.count.integerValue, "1");
});

test("several different visitors at the same moment all count, none is lost", async () => {
  const s = setup();
  const uids = Array.from({ length: 8 }, (_, i) => `visitor-${i}`);
  const results = await Promise.all(uids.map((uid, i) => watch(s, uid, VIDEO, { ip: `203.0.113.${10 + i}` })));
  assert.ok(results.every((r) => r.json.counted === true), JSON.stringify(results.map((r) => r.json)));
  assert.equal(total(s), 8);
});

test("a failed save never uses up the visitor's one chance: nothing is written, and the next try counts", async () => {
  const s = setup();
  s.cloud.state.failures.commit = { status: 503, googleStatus: "UNAVAILABLE" };
  const failed = await captureConsole(() => watch(s, "visitor-A"));
  assert.equal(failed.result.status, 503);
  assert.equal(total(s), 0);
  assert.equal(record(s, "visitor-A"), undefined, "no half-written record may be left behind");

  s.cloud.state.failures.commit = null;
  s.clock.t += DAY;
  const retry = await watch(s, "visitor-A");
  assert.equal(retry.json.counted, true);
  assert.equal(total(s), 1);
});

test("a video that doesn't exist is a 404 and leaves no visitor record behind", async () => {
  const s = setup();
  const r = await watch(s, "visitor-A", "vid_nosuchone");
  assert.equal(r.status, 404);
  assert.equal(r.json.code, "no_video");
  assert.equal(record(s, "visitor-A", "vid_nosuchone"), undefined);
});

test("nobody who isn't logged in (no token, a forged token, an expired token) is ever counted", async () => {
  const s = setup();
  const noToken = await watch(s, "x", VIDEO, { token: "" });
  assert.equal(noToken.status, 401);
  const forged = await captureConsole(() => watch(s, "visitor-A", VIDEO, { token: s.cloud.makeIdToken({ uid: "visitor-A", stranger: true }) }));
  assert.equal(forged.result.status, 401);
  const expired = await captureConsole(() => watch(s, "visitor-A", VIDEO, { token: s.cloud.makeIdToken({ uid: "visitor-A", exp: Math.floor(T0 / 1000) - 60 }) }));
  assert.equal(expired.result.status, 401);
  assert.equal(total(s), 0);
  assert.equal(record(s, "visitor-A"), undefined);
});

test("bad requests are refused and count nothing", async () => {
  const s = setup();
  const token = s.cloud.makeIdToken({ uid: "visitor-A", provider: "anonymous" });
  const send = (body) => invoke(s.handler, { url: "/api/engagement", body, token });
  assert.equal((await send({ action: "view" })).status, 400);
  assert.equal((await send({ action: "view", videoId: "../etc" })).status, 400);
  assert.equal((await send({ action: "view", videoId: "short" })).status, 400);
  assert.equal((await send({ action: "like", videoId: VIDEO })).status, 400);
  assert.equal((await invoke(s.handler, { method: "GET", url: "/api/engagement", token })).status, 405);
  assert.equal(total(s), 0);
});

test("the answer never carries a visitor id, token or key", async () => {
  const s = setup();
  const r = await watch(s, "visitor-A");
  const text = JSON.stringify(r.json) + JSON.stringify(r.headers);
  assert.ok(!text.includes("visitor-A"), "the visitor id must not be echoed");
  assert.ok(!/BEGIN PRIVATE KEY|Bearer|eyJ/.test(text), "no token or key may be echoed");
});
