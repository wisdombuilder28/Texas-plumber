// tests/helpers/video-page.js
//
// Plays a visit to the Recent Work: Videos page end to end, without a browser or a network:
//
//   * the REAL page script (video-engagement-live.js) runs inside Node's `vm`, with a fake <video>, a fake clock (so
//     "5 seconds of playing" and "the next day" take no time), a fake localStorage and a fake Firebase login;
//   * it talks to the REAL server code (api/engagement.js), backed by the in-memory fake cloud (fake-cloud.js).
//
// A Browser is one person's browser: it keeps its localStorage and its saved login between page loads, so "the same
// person comes back tomorrow" is just  browser.openPage()  again after moving the clock on.
//
// The page script is an ES module that imports Firebase from the web. Here its import lines are taken out and what they
// provided is stood in for; its exports are handed back through a global. If that script ever gets a kind of import or
// export this loader doesn't understand, prepare() says so instead of running something different from the real thing.

"use strict";

const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const engagementApi = require("../../api/engagement");
const { makeFakeCloud, invoke } = require("./fake-cloud");

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const T0 = Date.parse("2026-12-01T10:00:00.000Z");
const VIDEO = "vid_kitchen01";
const OTHER_VIDEO = "vid_bathroom2";
const SEEN_KEY = "ndf-video-views-v1"; // where the page script keeps its note of the videos it was counted for
const PAGE_SCRIPT = path.join(__dirname, "..", "..", "video-engagement-live.js");

// The server side: the real handler, an in-memory Firestore with two videos, and a clock the tests can move.
function makeServer() {
  const cloud = makeFakeCloud();
  const clock = { t: T0 };
  const now = () => new Date(clock.t);
  cloud.state.now = now;
  const handler = engagementApi.makeHandler({ env: cloud.env(), fetch: cloud.fetch, now, sleep: async () => {} });
  for (const id of [VIDEO, OTHER_VIDEO]) {
    const created = new Date(T0 - 30 * DAY).toISOString();
    cloud.state.docs.set(`videos/${id}`, { fields: { title: { stringValue: id } }, createTime: created, updateTime: created });
  }
  const total = (id = VIDEO) => {
    const d = cloud.state.docs.get(`videos/${id}`);
    return d && d.fields.viewCount ? Number(d.fields.viewCount.integerValue) : 0;
  };
  return { cloud, clock, handler, total };
}

const prepared = new Map();
function prepare(source) {
  if (prepared.has(source)) return prepared.get(source);
  const code = source
    .replace(/^import\s[\s\S]*?\sfrom\s+"[^"]+";[ \t]*$/gm, "")
    .replace(/^export\s+(async\s+)?function\s/gm, "$1function ");
  if (/^\s*(import|export)\s/m.test(code)) throw new Error("video-engagement-live.js has an import/export form that tests/helpers/video-page.js doesn't understand");
  const out = `"use strict";\n${code}\n;globalThis.__ndf = { buildStats, loadStats, trackPlayback };\n`;
  prepared.set(source, out);
  return out;
}

// Lets every promise that is waiting (the login token, the request, the server's answer ...) run to its end.
const settle = async () => {
  for (let i = 0; i < 60; i += 1) await new Promise((resolve) => setImmediate(resolve));
};

class FakeVideo {
  constructor() {
    this.paused = true;
    this.ended = false;
    this.seeking = false;
    this.readyState = 4; // plenty of data
    this.currentTime = 0;
    this.playbackRate = 1;
    this.listeners = {};
  }
  addEventListener(name, fn) {
    (this.listeners[name] = this.listeners[name] || []).push(fn);
  }
  removeEventListener(name, fn) {
    this.listeners[name] = (this.listeners[name] || []).filter((f) => f !== fn);
  }
  emit(name) {
    (this.listeners[name] || []).slice().forEach((fn) => fn());
  }
}

let browsersMade = 0; // every browser gets logins of its own, like real Firebase ids (which are random)

class Browser {
  constructor(server, options = {}) {
    this.server = server;
    this.id = (browsersMade += 1);
    this.source = options.source || fs.readFileSync(PAGE_SCRIPT, "utf8");
    this.store = new Map(); //          this browser's localStorage
    this.uid = null; //                 its saved Firebase login (an anonymous one is made the first time a page needs one)
    this.anonymousLogins = 0;
    this.localStorage = {
      getItem: (key) => (this.store.has(key) ? this.store.get(key) : null),
      setItem: (key, value) => void this.store.set(key, String(value)),
      removeItem: (key) => void this.store.delete(key),
    };
  }
  openPage() {
    return new Page(this);
  }
  // The saved login is gone but the rest of the browser stays: what happens when the owner logs out of the admin page
  // (the next public page starts a brand-new anonymous login).
  loseSavedLogin() {
    this.uid = null;
  }
  // "Clear browsing data": the saved login AND the page's own notes go.
  clearSiteData() {
    this.store.clear();
    this.uid = null;
  }
  notes() {
    return JSON.parse(this.localStorage.getItem(SEEN_KEY) || "{}");
  }
}

// One loaded page (a fresh script, its own timers and memory), like pressing refresh.
class Page {
  constructor(browser) {
    const server = browser.server;
    const page = this;
    this.browser = browser;
    this.server = server;
    this.requests = []; //  every request the script made: { action, videoId }
    this.logs = []; //      what it wrote to the console
    this.failWith = null; //  a status (say 503) to answer EVERY request with, instead of asking the server
    this.answers = {}; //     scripted answers by action: { view: [{ status, json }] }, used before the real server
    const t = (this.t = { now: 5000, seq: 0, timers: new Map() }); // the page's own clock and timers

    const makeUser = (uid) => ({ uid, getIdToken: async () => server.cloud.makeIdToken({ uid, provider: "anonymous" }) });
    const auth = { currentUser: browser.uid ? makeUser(browser.uid) : null, authStateReady: () => Promise.resolve() };
    // The page's idea of "now" follows the server's clock, so "tomorrow" is the same day for both.
    const FakeDate = class extends Date {
      constructor(...args) {
        if (args.length) super(...args);
        else super(server.clock.t);
      }
      static now() {
        return server.clock.t;
      }
    };
    const log = (...args) => page.logs.push(args.map(String).join(" "));
    const sandbox = {
      console: { log, info: log, warn: log, error: log },
      performance: { now: () => t.now },
      setTimeout: (fn, ms = 0) => {
        t.seq += 1;
        t.timers.set(t.seq, { at: t.now + Math.max(0, Number(ms) || 0), fn });
        return t.seq;
      },
      clearTimeout: (id) => void t.timers.delete(id),
      localStorage: browser.localStorage,
      sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
      location: { search: "" },
      document: { visibilityState: "visible", addEventListener() {}, removeEventListener() {}, getElementById: () => null },
      window: {},
      URLSearchParams,
      Date: FakeDate,
      // what the Firebase imports would have provided
      auth,
      db: {},
      onAuthStateChanged: () => () => {},
      signInAnonymously: async (a) => {
        browser.anonymousLogins += 1;
        browser.uid = `anon-${browser.id}-${browser.anonymousLogins}`; // saved by the browser, like Firebase does
        a.currentUser = makeUser(browser.uid);
        return { user: a.currentUser };
      },
      collection: () => ({}),
      doc: () => ({}),
      getDoc: async () => ({ exists: () => false }),
      getCountFromServer: async () => ({ data: () => ({ count: 0 }) }),
      runTransaction: async () => {},
      serverTimestamp: () => ({}),
      fetch: (url, init) => page.fetch(url, init),
    };
    vm.createContext(sandbox);
    vm.runInContext(prepare(browser.source), sandbox, { filename: "video-engagement-live.js" });
    this.api = sandbox.__ndf;
    this.sandbox = sandbox;
  }

  // The network: scripted answers first, then a forced failure, otherwise the real server.
  async fetch(url, init) {
    const body = JSON.parse(init.body);
    this.requests.push({ action: body.action, videoId: body.videoId, body });
    let status;
    let json;
    const scripted = this.answers[body.action];
    if (scripted && scripted.length) {
      ({ status, json } = scripted.shift());
    } else if (this.failWith) {
      status = this.failWith;
      json = { error: "down" };
    } else {
      const token = String((init.headers && init.headers.Authorization) || "").replace(/^Bearer\s+/, "");
      const r = await invoke(this.server.handler, { url, body, token });
      status = r.status;
      json = r.json;
    }
    return { ok: status >= 200 && status < 300, status, headers: { get: () => null }, json: async () => json };
  }

  // Moves this page's clock on, running its timers in order as they come due.
  advance(ms) {
    const t = this.t;
    const target = t.now + ms;
    for (;;) {
      let nextId = null;
      let nextAt = Infinity;
      for (const [id, timer] of t.timers) {
        if (timer.at <= target && timer.at < nextAt) {
          nextId = id;
          nextAt = timer.at;
        }
      }
      if (nextId === null) break;
      const timer = t.timers.get(nextId);
      t.timers.delete(nextId);
      t.now = Math.max(t.now, timer.at);
      timer.fn();
    }
    t.now = target;
  }

  // A <video> that the player has handed to the script to watch.
  attach(videoId) {
    const video = new FakeVideo();
    const stop = this.api.trackPlayback(video, { id: videoId });
    return { video, stop };
  }

  // Plays it for `seconds` of real time (the picture moves on with the clock), in tenths of a second.
  async play(handle, seconds) {
    const { video } = handle;
    video.paused = false;
    video.emit("playing");
    for (let i = 0; i < Math.round(seconds * 10); i += 1) {
      video.currentTime += 0.1;
      this.advance(100);
      video.emit("timeupdate");
    }
    await settle();
  }

  async pause(handle) {
    handle.video.paused = true;
    handle.video.emit("pause");
    await settle();
  }

  viewRequests(videoId) {
    return this.requests.filter((r) => r.action === "view" && (videoId === undefined || r.videoId === videoId));
  }
}

module.exports = { makeServer, Browser, settle, HOUR, DAY, T0, VIDEO, OTHER_VIDEO, SEEN_KEY };
