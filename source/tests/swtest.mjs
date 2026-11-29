import fs from "node:fs";
// --- mock service worker environment
const listeners = {};
const store = new Map();          // url -> Response clone
let online = true;
const cacheObj = (name) => ({
  addAll: async (paths) => { for (const p of paths) { const u = new URL(p, "https://site.test/"); const r = await netFetch(u.href); if (!r.ok) throw new Error("addAll failed " + p); store.set(u.href, r); } },
  match: async (req, opts = {}) => { const key = typeof req === "string" ? new URL(req, "https://site.test/").href : req.url; const hit = store.get(key); return hit ? hit.clone() : undefined; },
  put: async (req, res) => { store.set(req.url, res); },
});
const caches = { open: async (n) => cacheObj(n), keys: async () => ["old-cache"], delete: async () => true };
const diskSite = new Map();       // "server" contents
for (const f of ["index.html","app.css","app.js","manifest.webmanifest","sw.js"]) diskSite.set("https://site.test/" + f, fs.readFileSync("../" + f));
diskSite.set("https://site.test/", fs.readFileSync("../index.html"));
for (const f of ["icon-192.png","icon-512.png","maskable-512.png"]) diskSite.set("https://site.test/icons/" + f, fs.readFileSync("../icons/" + f));
const netFetch = async (url) => {
  if (!online) throw new TypeError("network down");
  const body = diskSite.get(url);
  if (!body) return new Response("nope", { status: 404 });
  return new Response(body);
};
globalThis.caches = caches;
globalThis.fetch = (req) => netFetch(typeof req === "string" ? req : req.url);
globalThis.Response = Response;
const self = { addEventListener: (t, fn) => (listeners[t] = fn), skipWaiting: async () => {}, clients: { claim: async () => {} }, location: new URL("https://site.test/sw.js") };
globalThis.self = self;

(0, eval)(fs.readFileSync("../sw.js", "utf8"));
const waitUntil = async (ev) => { let p; ev.waitUntil = (x) => (p = x); listeners.install ? null : null; return p; };
const runEvent = async (type, ev) => { let p; ev.waitUntil = (x) => (p = x); listeners[type](ev); await p; };

// install: precache with server up
await runEvent("install", {});
console.log("precached entries:", store.size);

// activate
await runEvent("activate", {});
console.log("old caches deleted (mock)");

// go offline: server dead
online = false;
const fetchOne = (url, mode = "same-origin") => new Promise((resolve) => {
  const ev = { request: { url, method: "GET", mode }, respondWith: (p) => resolve(p) };
  listeners.fetch(ev);
});
const r1 = await fetchOne("https://site.test/app.js");
console.log("offline app.js status:", r1.status, "bytes:", (await r1.text()).length);
const r2 = await fetchOne("https://site.test/icons/icon-192.png");
console.log("offline icon status:", r2.status);
const r3 = await fetchOne("https://site.test/some/route", "navigate");
console.log("offline navigate fallback status:", r3.status, "is index:", (await r3.text()).includes("omniconvert"));
const r4 = await fetchOne("https://site.test/missing.json").catch((e) => "rejected: " + e.message);
console.log("offline unknown asset ->", typeof r4 === "string" ? r4 : r4.status);
