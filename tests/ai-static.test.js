"use strict";
// Static safety checks for the AI assistant. They read the project's files only: no packages, no network, no servers.
//
//   node --test tests/ai-static.test.js        (or:  npm run test:ai)
//
// What they protect: no secret ever ships to a visitor's browser, the database rules stay closed for enquiries,
// the add-on needs no new packages, and the files the service worker pre-caches really exist (if one is missing,
// the whole service worker fails to install).

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { builtinModules } = require("module");

const ROOT = path.resolve(__dirname, "..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");
const exists = (rel) => fs.existsSync(path.join(ROOT, rel));

function walk(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === ".git") continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else out.push(full);
  }
  return out;
}
const relative = (file) => path.relative(ROOT, file).split(path.sep).join("/");

// Everything Vercel would hand to a visitor: all files except the api/ functions and what .vercelignore removes.
function publicFiles() {
  const ignored = read(".vercelignore")
    .split(/\r?\n/)
    .map((line) => line.trim().replace(/\/$/, ""))
    .filter((line) => line && !line.startsWith("#"));
  return walk(ROOT)
    .map(relative)
    .filter((rel) => !rel.startsWith("api/"))
    .filter((rel) => !ignored.some((item) => rel === item || rel.startsWith(item + "/")))
    .filter((rel) => !/\.(png|jpe?g|webp|gif|ico|svg|mp4|webm|woff2?|ttf|pdf)$/i.test(rel));
}

test(".vercelignore keeps the tests and the setup guide off the public website", () => {
  const publicList = publicFiles();
  assert.ok(!publicList.some((rel) => rel.startsWith("tests/")), "tests/ would be public");
  assert.ok(!publicList.includes("AI_SETUP.md"), "AI_SETUP.md would be public");
});

test("no API key, provider address or private-key material is in any publicly served file", () => {
  const everywhere = [
    [/gsk_[A-Za-z0-9]{12,}/, "a Groq-style API key"],
    [/GROQ_API_KEY|GROQ_MODEL/, "the AI key/model setting names"],
    [/api\.groq\.com/, "the AI provider's address"],
  ];
  const inCode = [
    [/-----BEGIN [A-Z ]*PRIVATE KEY-----/, "a private key"],
    [/"private_key"\s*:/, "a service-account private key"],
  ];
  for (const rel of publicFiles()) {
    const text = read(rel);
    for (const [pattern, what] of everywhere) assert.ok(!pattern.test(text), `${rel} contains ${what}`);
    if (/\.(js|html|css|json|webmanifest)$/i.test(rel)) {
      for (const [pattern, what] of inCode) assert.ok(!pattern.test(text), `${rel} contains ${what}`);
    }
  }
});

test("the browser-side AI files do not know which AI provider is used", () => {
  const files = ["chat-widget.js", "chat-widget.css", "nav.js", "admin/enquiries.html", "admin/enquiries.css", "admin/js/enquiries-admin.js"];
  for (const rel of files) assert.ok(!/groq|gemini|openai|deepseek|api[_-]?key/i.test(read(rel)), `${rel} mentions a provider or key`);
});

test("the AI key and model are read only from the server's environment, never written in a file", () => {
  const groq = read("api/_lib/ai/groq.js");
  assert.match(groq, /GROQ_API_KEY/);
  assert.match(groq, /GROQ_MODEL/);
  for (const file of walk(path.join(ROOT, "api"))) {
    const text = fs.readFileSync(file, "utf8");
    assert.ok(!/gsk_[A-Za-z0-9]{12,}/.test(text), `${relative(file)} has a key written in it`);
  }
  assert.ok(!/["'`]gsk_/.test(groq.replace(/\/gsk_\[A-Za-z0-9\]\{8,\}\/g/, "")), "groq.js has a key-looking string");
});

test("nothing logs messages, keys or login tokens on the server", () => {
  const files = ["api/chat.js", "api/lead.js", "api/enquiries.js", ...fs.readdirSync(path.join(ROOT, "api/_lib")).map((f) => "api/_lib/" + f), ...fs.readdirSync(path.join(ROOT, "api/_lib/ai")).map((f) => "api/_lib/ai/" + f)].filter((f) => f.endsWith(".js"));
  for (const rel of files) {
    read(rel)
      .split("\n")
      .filter((line) => /console\.(log|info|warn|error|debug)/.test(line) && !/^\s*\/\//.test(line))
      .forEach((line) => {
        assert.ok(!/apiKey|API_KEY|Authorization|Bearer|private_key|password|\.(phone|email)\b|\b(body|payload|lead|input|conversation|messages|history)\b\./i.test(line), `${rel} logs something sensitive: ${line.trim()}`);
      });
  }
});

test("browser code never writes HTML from text (no innerHTML, no eval) so a visitor's words can't run as code", () => {
  const banned = /\.(innerHTML|outerHTML)\s*=|insertAdjacentHTML\s*\(|document\.write(ln)?\s*\(|\beval\s*\(|new Function\s*\(/;
  for (const rel of ["chat-widget.js", "admin/js/enquiries-admin.js"]) assert.ok(!banned.test(read(rel)), `${rel} builds HTML or runs text as code`);
});

test("the chat window only talks to this site's own /api/chat and /api/lead", () => {
  const widget = read("chat-widget.js");
  assert.match(widget, /\/api\/chat/);
  assert.match(widget, /\/api\/lead/);
  assert.ok(!/fetch\(\s*["'`]https?:/.test(widget), "chat-widget.js fetches an outside address");
  assert.ok(!/XMLHttpRequest|sendBeacon|WebSocket|importScripts/.test(widget), "chat-widget.js uses another way to send data");
});

test("the admin Enquiries page reads and changes enquiries only through /api/enquiries with the admin's login token", () => {
  const code = read("admin/js/enquiries-admin.js");
  assert.match(code, /\/api\/enquiries/);
  assert.match(code, /Authorization/);
  assert.ok(!/collection\(|getDocs\(|onSnapshot\(|setDoc\(|addDoc\(|deleteDoc\(|updateDoc\(/.test(code), "it talks to Firestore directly");
  assert.match(code, /requireAuth/, "it must sit behind the existing admin sign-in guard");
});

test("firestore.rules: enquiries are closed to every browser and the catch-all deny is still last", () => {
  const rules = read("firestore.rules");
  const block = rules.search(/match \/enquiries\/\{[A-Za-z]+\}\s*\{\s*allow read, write: if false;\s*\}/);
  const catchAll = rules.search(/match \/\{document=\*\*\}\s*\{\s*allow read, write: if false;\s*\}/);
  assert.ok(block >= 0, "no explicit closed rule for enquiries");
  assert.ok(catchAll > block, "the catch-all deny must come after it");
  assert.ok(!/allow\s+(write|create|update|delete)[^;]*if\s+true/.test(rules), "some rule lets anyone write");
});

test("the add-on needs no new packages (server code uses only Node's own modules)", () => {
  const pkg = JSON.parse(read("package.json"));
  for (const key of ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]) assert.ok(!pkg[key] || Object.keys(pkg[key]).length === 0, `package.json has ${key}`);
  const builtins = new Set([...builtinModules, ...builtinModules.map((m) => "node:" + m)]);
  const files = ["api/chat.js", "api/lead.js", "api/enquiries.js", ...walk(path.join(ROOT, "api/_lib")).map(relative)].filter((f) => f.endsWith(".js"));
  for (const rel of files) {
    const code = read(rel).split("\n").filter((line) => !/^\s*(\/\/|\/\*|\*)/.test(line)).join("\n");
    for (const match of code.matchAll(/require\(\s*["']([^"']+)["']\s*\)/g)) {
      const name = match[1];
      if (name.startsWith(".")) {
        assert.ok(exists(path.posix.join(path.posix.dirname(rel), name + (name.endsWith(".js") ? "" : ".js"))), `${rel} requires ${name}, which does not exist`);
      } else {
        assert.ok(builtins.has(name), `${rel} needs the package "${name}"`);
      }
    }
  }
});

test("Vercel: the project stays within 12 functions and the AI endpoints have a time limit", () => {
  const functions = fs.readdirSync(path.join(ROOT, "api")).filter((f) => f.endsWith(".js"));
  assert.ok(functions.length <= 12, `${functions.length} functions, the free plan allows 12`);
  for (const name of ["chat", "lead", "enquiries"]) assert.ok(functions.includes(name + ".js"), `api/${name}.js is missing`);
  const config = JSON.parse(read("vercel.json"));
  for (const name of ["api/chat.js", "api/lead.js", "api/enquiries.js"]) {
    const limit = config.functions && config.functions[name] && config.functions[name].maxDuration;
    assert.ok(limit > 0 && limit <= 60, `${name} needs a maxDuration of 60 seconds or less`);
  }
});

test("service worker: never caches /api or /admin, and every file it pre-caches exists", () => {
  const sw = read("sw.js");
  assert.match(sw, /startsWith\("\/api"\)/);
  assert.match(sw, /startsWith\("\/admin"\)/);
  const list = /PRECACHE_URLS\s*=\s*\[([\s\S]*?)\]/.exec(sw);
  assert.ok(list, "could not find PRECACHE_URLS");
  const urls = [...list[1].matchAll(/["'`](\/[^"'`]*)["'`]/g)].map((m) => m[1]);
  assert.ok(urls.includes("/chat-widget.js") && urls.includes("/chat-widget.css"), "the chat window files are not pre-cached");
  for (const url of urls) {
    assert.ok(!url.includes("?"), `${url} has a query string, so the pre-cache would miss it`);
    if (/\.[a-z0-9]+$/i.test(url)) assert.ok(exists(url.slice(1)), `${url} is pre-cached but missing: the service worker would fail to install`);
  }
});

test("nav.js loads the chat window only on public pages and can be switched off in one place", () => {
  const nav = read("nav.js");
  const at = nav.indexOf("ENABLE_CHAT");
  assert.ok(at > 0, "ENABLE_CHAT switch is missing");
  const loader = nav.slice(at);
  assert.match(loader, /startsWith\("\/admin"\)/);
  assert.match(loader, /\/chat-widget\.js/);
  assert.match(loader, /\/chat-widget\.css/);
});

test("the admin pages link to Enquiries and the 'Messages - Soon' placeholder is gone", () => {
  for (const page of ["dashboard", "gallery", "videos", "enquiries"]) {
    const html = read(`admin/${page}.html`);
    assert.ok(html.includes("/admin/enquiries.html"), `${page}.html has no Enquiries link`);
    assert.ok(!/Messages\s*<em>/.test(html), `${page}.html still has the placeholder`);
  }
});

test("the AI is told to keep to verified facts: the knowledge file lists what must be confirmed by the owner", () => {
  const knowledge = read("api/_lib/knowledge.js");
  assert.match(knowledge, /VERIFIED|verified/);
  assert.match(knowledge, /\+234 ?901 ?683 ?6967|2349016836967/);
});
