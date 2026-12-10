// A browser small enough to hold, for the two scripts this Worker GENERATES.
//
// The notify tests around it are all greps over the served text, and a grep
// cannot see #60: `pushManager.subscribe(` is present whether or not anything
// waited for an active worker. So this runs the real served script instead.
//
// THE STUB IS BORN IN THE STATE THAT BREAKS THE BUG. A registration handed back
// already-active passes the broken code, which is exactly why this shipped — so
// `bornInstalling` starts with active: null and an 'installing' worker, and
// subscribe() enforces the browser's own precondition with the browser's own
// message. What it asserts is that our code respects that precondition; it is
// not evidence about what a real browser does, which is what the live check in
// docs/ is for.
import vm from "node:vm";

class FakeWorker extends EventTarget {
  constructor(state) { super(); this._state = state; }
  get state() { return this._state; }
  set state(v) { this._state = v; this.dispatchEvent(new Event("statechange")); }
}

/** A registration as a FIRST-EVER register() returns one: no active worker yet. */
export function bornInstalling(log = []) {
  const sw = new FakeWorker("installing");
  const reg = {
    log, installing: sw, waiting: null, active: null,
    pushManager: {
      getSubscription: async () => null,
      subscribe: async () => {
        if (!reg.active) throw new Error("Subscribing for push requires an active service worker");
        log.push("subscribe");
        return { endpoint: "https://push.example/dev", keys: { p256dh: "B", auth: "a" } };
      },
    },
    /** What the browser does once install resolves. */
    activate() { reg.installing = null; reg.active = sw; sw.state = "activated"; },
    /** What it does when install rejects. */
    fail() { reg.installing = null; sw.state = "redundant"; },
  };
  return reg;
}

/**
 * The RACE the immediate state re-read guards, modelled.
 *
 * A real registration can move from `installing` to `activated` between the
 * `reg.active` check and the `statechange` listener going on. Nothing in a
 * synchronous stub can interleave there, so this makes `active` a getter that
 * reads null exactly once and completes activation as a side effect of that
 * read. From the caller's point of view that is the same window: the check said
 * "not active", and by the time the listener is attached the event it is waiting
 * for has already fired. Code that only ever waits for a future event hangs
 * here; code that re-reads the state resolves.
 */
export function activatesDuringTheCheck(log = []) {
  const reg = bornInstalling(log);
  const sw = reg.installing;
  let firstRead = true;
  Object.defineProperty(reg, "active", {
    get() {
      if (!firstRead) return sw;
      firstRead = false;
      // The browser finishes installing right here — after the check has read
      // null, and before any listener exists to hear the statechange.
      sw.state = "activated";
      return null;
    },
  });
  return reg;
}

/**
 * Run the served /notify.js against a given registration and permission.
 *
 * `clock` is an optional `{ t }` whose `t` is what the script's Date.now()
 * reads, so a test can move time between load and a later event. The returned
 * `fire(target, type, event)` dispatches to what the script registered on
 * `window` or `document`, and `reloads()` counts location.reload() calls.
 */
export function runNotifyJs(source, { permission = "default", reg, clock = null }) {
  const el = () => ({ hidden: true, textContent: "", disabled: false, _clicks: [],
    addEventListener(t, f) { if (t === "click") this._clicks.push(f); } });
  const box = el(), msg = el(), btn = el();
  const posted = [];
  const listeners = { window: {}, document: {} };
  const on = (where) => (t, f) => { (listeners[where][t] ||= []).push(f); };
  let reloads = 0;
  const ClockDate = clock ? class extends Date { static now() { return clock.t; } } : Date;
  const ctx = {
    console: { info() {}, warn() {}, error() {} },
    setTimeout, clearTimeout, atob, Promise, Error, Date: ClockDate, JSON, Event,
    addEventListener: on("window"),
    document: { getElementById: (id) => ({ notify: box, "notify-state": msg, "notify-btn": btn }[id]),
      addEventListener: on("document"), visibilityState: "visible" },
    location: { reload() { reloads++; } },
    fetch: async (u) => { posted.push(u); return { ok: true, status: 200 }; },
    PushManager: function () {},
    Notification: { permission, requestPermission: async () => "granted" },
    navigator: {
      userAgent: "Mozilla/5.0 (X11; Linux x86_64) Chrome/120",
      platform: "Linux x86_64", maxTouchPoints: 0,
      serviceWorker: { addEventListener() {},
        register: async () => { reg.log.push("register"); return reg; } },
    },
  };
  ctx.window = ctx;
  ctx.window.matchMedia = () => ({ matches: false });
  vm.createContext(ctx);
  vm.runInContext(source, ctx);
  return {
    box, msg, btn, posted, click: () => btn._clicks[0](),
    fire: (where, type, event = {}) => { for (const f of listeners[where][type] || []) f(event); },
    reloads: () => reloads,
  };
}

/**
 * Fire the served /sw.js install handler, optionally with a cache that cannot
 * fetch.
 *
 * `added` RECORDS WHAT WAS CACHED rather than leaving the caller to grep the
 * source. A regex over the served script cannot tell `await c.add("/offline")`
 * from the same line sitting under a condition that is never true — the string
 * is present either way, so a "still precaches" assertion written that way is
 * green against a worker that caches nothing. This is the observation the
 * assertion needs.
 */
export function runInstall(source, { addFails = false } = {}) {
  let waited = null, skipWaiting = false;
  const added = [];
  const ctx = { console: { info() {}, warn() {}, error() {} }, Promise, Error, Response,
    caches: { open: async () => ({ add: async (u) => {
        if (addFails) throw new TypeError("Failed to fetch");
        added.push(u); } }),
      keys: async () => [], delete: async () => {}, match: async () => undefined },
    self: { addEventListener: (t, f) => { if (t === "install") f({ waitUntil: (p) => { waited = p; } }); },
      skipWaiting: async () => { skipWaiting = true; },
      clients: { claim: async () => {}, matchAll: async () => [], openWindow: async () => {} } } };
  vm.createContext(ctx);
  vm.runInContext(source, ctx);
  return { settled: () => waited, skipped: () => skipWaiting, added: () => added };
}

/**
 * Tap a notification in the served /sw.js (#71).
 *
 * `queue` is what /queue.json answers: an object is a 200 JSON body, a number
 * is a bare status, and `throws` is a fetch that never reaches the origin.
 * `opened` RECORDS WHERE THE TAP WENT, which is the observation the assertions
 * need, and `fetched` what the worker asked the origin for.
 */
export async function runClick(source, { url, queue = null, throws = false, windows = [] } = {}) {
  const opened = [], fetched = [];
  let waited = null, onClick = null;
  const ctx = { console: { info() {}, warn() {}, error() {} }, Promise, Error, Response, Array, URL,
    fetch: async (u) => {
      fetched.push(u);
      if (throws) throw new TypeError("Failed to fetch");
      if (typeof queue === "number") return new Response("", { status: queue });
      return new Response(JSON.stringify(queue), { status: 200, headers: { "content-type": "application/json" } });
    },
    caches: { open: async () => ({ add: async () => {} }), keys: async () => [], delete: async () => {}, match: async () => undefined },
    self: { location: { origin: "https://desk.bounded.tools" },
      addEventListener: (t, f) => { if (t === "notificationclick") onClick = f; },
      skipWaiting: async () => {},
      clients: { claim: async () => {}, matchAll: async () => windows, openWindow: async (u) => { opened.push(u); } } } };
  vm.createContext(ctx);
  vm.runInContext(source, ctx);
  onClick({ notification: { close() {}, data: { url } }, waitUntil: (p) => { waited = p; } });
  await waited;
  return { opened, fetched };
}

/** Let the pending microtask/timer chain drain. */
export const settle = async (n = 8) => { for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 0)); };
