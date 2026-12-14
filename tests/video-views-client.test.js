// tests/video-views-client.test.js
//
// End to end: the REAL page script (video-engagement-live.js) and the REAL server (api/engagement.js) play out a visitor's
// visits to the Recent Work: Videos page, with a fake clock so "the next day" takes no time (tests/helpers/video-page.js).
//
//   Rule: the same person watching the same video again adds nothing to its views, however many days they come back.
//
// Run:  npm run test:views

"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const { makeServer, Browser, settle, HOUR, DAY, T0, VIDEO, OTHER_VIDEO, SEEN_KEY } = require("./helpers/video-page");

// One visit: a fresh page load, the video starts, it plays for `seconds`, the visitor leaves.
async function visit(browser, { videoId = VIDEO, seconds = 6 } = {}) {
  const page = browser.openPage();
  const watching = page.attach(videoId);
  await page.play(watching, seconds);
  watching.stop();
  await settle();
  return page;
}

// ===========================================================================
// The rule, as the visitor lives it
// ===========================================================================
test("5 seconds of watching counts once; playing more, pausing and replaying on the same page adds nothing", async () => {
  const server = makeServer();
  const browser = new Browser(server);
  const page = browser.openPage();
  const watching = page.attach(VIDEO);
  await page.play(watching, 6);
  assert.equal(page.viewRequests().length, 1);
  assert.equal(server.total(), 1);
  assert.ok(browser.notes()[VIDEO], "the browser noted that it was counted for this video");

  await page.pause(watching);
  await page.play(watching, 20);
  await page.pause(watching);
  await page.play(watching, 20);
  assert.equal(page.viewRequests().length, 1, "no second report on the same page");
  assert.equal(server.total(), 1);
});

test("less than 5 seconds never counts, and the seconds add up across plays", async () => {
  const server = makeServer();
  const browser = new Browser(server);
  const page = browser.openPage();
  const watching = page.attach(VIDEO);
  await page.play(watching, 3);
  await page.pause(watching);
  assert.equal(page.viewRequests().length, 0, "3 seconds is not a view");
  assert.equal(server.total(), 0);
  assert.deepEqual(browser.notes(), {});

  await page.play(watching, 3); // 3 + 3 seconds in all
  assert.equal(page.viewRequests().length, 1);
  assert.equal(server.total(), 1);
});

test("THE BUG: the same person coming back every day for a month adds exactly one view", async () => {
  const server = makeServer();
  const browser = new Browser(server); // the same browser, the same silent login, every time
  let reports = 0;
  for (let day = 0; day < 31; day += 1) {
    server.clock.t = T0 + day * DAY + 3 * HOUR; // a different time of day, too
    const page = await visit(browser);
    reports += page.viewRequests().length;
    assert.equal(server.total(), 1, `the views must still be 1 on day ${day}`);
  }
  assert.equal(reports, 1, "the page only ever asked the server once: after that this browser knew it was counted");
  assert.equal(browser.anonymousLogins, 1, "it really was one and the same login all month");
});

test("coming back after longer gaps (2 days, 3 days, a week, 90 days, 2 years) adds nothing either", async () => {
  const server = makeServer();
  const browser = new Browser(server);
  await visit(browser);
  for (const days of [1, 2, 3, 7, 90, 730]) {
    server.clock.t = T0 + days * DAY;
    const page = await visit(browser);
    assert.equal(page.viewRequests().length, 0, `after ${days} days`);
    assert.equal(server.total(), 1, `after ${days} days`);
  }
});

test("the owner logs out of the admin page (their anonymous login is replaced) and watches next day: still not counted again", async () => {
  const server = makeServer();
  const browser = new Browser(server);
  await visit(browser);
  assert.equal(server.total(), 1);

  browser.loseSavedLogin(); // admin logout: the next public page starts a brand-new anonymous login
  server.clock.t = T0 + DAY;
  const page = await visit(browser);
  assert.equal(browser.anonymousLogins, 2, "the visitor really did get a new login");
  assert.equal(page.viewRequests().length, 0, "...but the browser's own note stopped the page from asking");
  assert.equal(server.total(), 1);
});

test("KNOWN LIMIT: clearing the browser's data makes the visitor a new one, who counts once more", async () => {
  // Nothing on a site can recognise someone who has wiped everything it could remember them by (or who is on another
  // phone or in a private window). Each such new visitor still counts only once.
  const server = makeServer();
  const browser = new Browser(server);
  await visit(browser);
  browser.clearSiteData();
  server.clock.t = T0 + DAY;
  await visit(browser);
  assert.equal(server.total(), 2);
  server.clock.t = T0 + 2 * DAY;
  const page = await visit(browser);
  assert.equal(page.viewRequests().length, 0);
  assert.equal(server.total(), 2);
});

test("if only the browser's note is lost (the login is kept), the server still refuses, and the note is rebuilt", async () => {
  const server = makeServer();
  const browser = new Browser(server);
  await visit(browser);
  browser.store.clear(); // the note is gone, the login is not

  server.clock.t = T0 + 2 * DAY;
  const page = await visit(browser);
  assert.equal(page.viewRequests().length, 1, "it has to ask, having no note");
  assert.equal(server.total(), 1, "...and the server says it was counted before");
  assert.ok(browser.notes()[VIDEO], "so the note is written again");

  server.clock.t = T0 + 3 * DAY;
  assert.equal((await visit(browser)).viewRequests().length, 0, "and the next visit doesn't ask at all");
});

test("a note left by the earlier 24-hour version means 'already counted' too, whether it was still running or had run out", async () => {
  for (const until of [T0 + DAY, T0 - 2 * DAY]) {
    const server = makeServer();
    const browser = new Browser(server);
    browser.localStorage.setItem(SEEN_KEY, JSON.stringify({ [VIDEO]: until }));
    const page = await visit(browser);
    assert.equal(page.viewRequests().length, 0, `note with time ${new Date(until).toISOString()}`);
  }
});

test("a page that stays open for more than a day does not count the same video again", async () => {
  const server = makeServer();
  const browser = new Browser(server);
  const page = browser.openPage();
  const watching = page.attach(VIDEO);
  await page.play(watching, 6);
  assert.equal(server.total(), 1);

  server.clock.t += 25 * HOUR;
  page.advance(25 * HOUR);
  await page.pause(watching);
  await page.play(watching, 15);
  assert.equal(page.viewRequests().length, 1);
  assert.equal(server.total(), 1);
});

test("each video counts once, separately; going back to either later adds nothing", async () => {
  const server = makeServer();
  const browser = new Browser(server);
  await visit(browser, { videoId: VIDEO });
  await visit(browser, { videoId: OTHER_VIDEO });
  assert.equal(server.total(VIDEO), 1);
  assert.equal(server.total(OTHER_VIDEO), 1);

  server.clock.t = T0 + 4 * DAY;
  assert.equal((await visit(browser, { videoId: VIDEO })).viewRequests().length, 0);
  assert.equal((await visit(browser, { videoId: OTHER_VIDEO })).viewRequests().length, 0);
  assert.equal(server.total(VIDEO), 1);
  assert.equal(server.total(OTHER_VIDEO), 1);
});

test("two different people each count once", async () => {
  const server = makeServer();
  const ann = new Browser(server);
  const ben = new Browser(server);
  await visit(ann);
  await visit(ben);
  assert.equal(server.total(), 2);
  server.clock.t = T0 + DAY;
  await visit(ann);
  await visit(ben);
  assert.equal(server.total(), 2);
});

// ===========================================================================
// Failures must never use up the one chance
// ===========================================================================
test("a report that fails is retried, is not remembered as counted, and the visitor can still be counted afterwards", async () => {
  const server = makeServer();
  const browser = new Browser(server);
  const page = browser.openPage();
  page.failWith = 503; // the server can't be reached properly
  const watching = page.attach(VIDEO);
  await page.play(watching, 6);
  assert.equal(page.viewRequests().length, 1);
  page.advance(15000); // the first quiet retry
  await settle();
  page.advance(45000); // the second
  await settle();
  assert.equal(page.viewRequests().length, 3, "one report and two quiet retries, then it gives up");
  assert.equal(server.total(), 0);
  assert.deepEqual(browser.notes(), {}, "a failed report must not be noted as counted");

  page.failWith = null; // the connection is back; another 5 seconds of watching earns another try
  await page.pause(watching);
  await page.play(watching, 6);
  assert.equal(page.viewRequests().length, 4);
  assert.equal(server.total(), 1);
  assert.ok(browser.notes()[VIDEO]);
});

test("a refusal that asking again can't change (say, a video that no longer exists) is not noted and not repeated on the page", async () => {
  const server = makeServer();
  const browser = new Browser(server);
  const page = await visit(browser, { videoId: "vid_deleted001" });
  assert.equal(page.viewRequests().length, 1);
  assert.deepEqual(browser.notes(), {});
  assert.equal(server.total(VIDEO), 0);
});

// ===========================================================================
// Server and page may be updated at different moments
// ===========================================================================
test("an older server that still answers with a 'next time' date works with this page: counted once, never asked again", async () => {
  const server = makeServer();
  const browser = new Browser(server);
  const page = browser.openPage();
  page.answers.view = [{ status: 200, json: { ok: true, counted: true, viewCount: 5, nextEligibleAt: new Date(T0 + DAY).toISOString() } }];
  const watching = page.attach(VIDEO);
  await page.play(watching, 6);
  assert.equal(page.viewRequests().length, 1);
  assert.ok(browser.notes()[VIDEO]);

  server.clock.t = T0 + 3 * DAY;
  assert.equal((await visit(browser)).viewRequests().length, 0);
});

test("the older answer 'recent' (counted in the last 24 hours) is understood as 'already counted'", async () => {
  const server = makeServer();
  const browser = new Browser(server);
  const page = browser.openPage();
  page.answers.view = [{ status: 200, json: { ok: true, counted: false, reason: "recent", viewCount: null, nextEligibleAt: new Date(T0 + DAY).toISOString() } }];
  const watching = page.attach(VIDEO);
  await page.play(watching, 6);
  assert.ok(browser.notes()[VIDEO]);
  server.clock.t = T0 + 3 * DAY;
  assert.equal((await visit(browser)).viewRequests().length, 0);
});
