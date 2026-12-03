// A client can neither cache-bust to origin nor steer the Worker's outbound
// fetch (#13). The property holds by construction today; these pins make it
// guaranteed, so a "?since=" passthrough or a dropped cacheEverything fails here.
//
// Pin 3 (an unrecognised hostname falls to desk, never to a client-named
// surface) is already covered by "an unrecognised host gets the front door" in
// test/worker.test.mjs, so it is not duplicated here.
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import worker from "../src/worker.js";

const ENV = {
  FEED_URL: "https://feed.example/board.json",
  PRS_FEED_URL: "https://feed.example/prs.json",
  CI_FEED_URL: "https://feed.example/ci.json",
  DESK_LIMIT: "25",
};
const CONFIGURED = new Set([ENV.FEED_URL, ENV.PRS_FEED_URL, ENV.CI_FEED_URL]);
const HOSTS = ["desk.bounded.tools", "issues.bounded.tools", "claims.bounded.tools", "prs.bounded.tools"];

let realFetch;
/** Every outbound fetch: its URL exactly as passed, and its options. */
let calls;
beforeEach(() => {
  realFetch = globalThis.fetch;
  calls = [];
  globalThis.fetch = async (url, opts) => {
    calls.push({ url, opts });
    return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
  };
});
afterEach(() => { globalThis.fetch = realFetch; });

// Adversarial paths. Each is kept as written; the router sees what URL parsing
// makes of it, and the pin holds either way.
const PATHS = [
  "/", "/?x=1", "/?x=1&y=2&FEED_URL=https://evil.example/x", "/?url=https://evil.example/",
  "/board.json", "/board.json?x=1", "/board.json?cb=" + "9".repeat(64),
  "/../", "/../board.json", "/a/../board.json", "/%2e%2e/%2e%2e/board.json", "/..%2fboard.json",
  "/%2Fevil.example/", "/%23", "/%23x=1", "/board.json%23x", "/#frag", "/board.json#frag",
  "/%00", "/%ff", "//evil.example/board.json", "/https://evil.example/",
  // each other known GET route
  "/healthz", "/manifest.webmanifest", "/notify.js", "/icon.svg", "/icon-200.png", "/icon-460.png",
  "/icon-1024.png", "/apple-touch-icon.png", "/apple-touch-icon-precomposed.png", "/offline",
  "/sw.js", "/pending", "/queue", "/queue.json", "/human", "/human/abc", "/human/abc.json",
  "/login", "/subscribe", "/does-not-exist",
];

const HEADERS = [
  {},
  { "cache-control": "no-cache" },
  { "cache-control": "no-cache, no-store, max-age=0", pragma: "no-cache" },
  { "x-forwarded-host": "evil.example" },
  { "x-forwarded-host": "issues.bounded.tools", "x-forwarded-proto": "http" },
  { "x-original-url": "https://evil.example/", "x-rewrite-url": "/evil", forwarded: "host=evil.example" },
  { host: "evil.example" },
  { host: "not-in-hosts.example:8443" },
  { "if-none-match": "*", "if-modified-since": "Thu, 01 Jan 1970 00:00:00 GMT" },
];

async function drive(host, path, headers) {
  try {
    await worker.fetch(new Request(`https://${host}${path}`, { headers }), ENV);
  } catch { /* an adversarial request may be refused; the pin is about fetch */ }
}

test("no request shape moves the outbound fetch off the configured feed URLs (#13)", async () => {
  const hosts = [...HOSTS, "evil.example", "bounded-desk.workers.dev"];
  for (const host of hosts) {
    for (const path of PATHS) {
      for (const headers of HEADERS) {
        calls.length = 0;
        await drive(host, path, headers);
        for (const { url } of calls) {
          assert.ok(
            typeof url === "string" && CONFIGURED.has(url),
            `${host}${path} ${JSON.stringify(headers)} fetched ${String(url)}`,
          );
        }
      }
    }
  }
});

test("the board routes do reach the feed, so the pin above is not vacuous (#13)", async () => {
  for (const [host, want] of [
    ["issues.bounded.tools", [ENV.FEED_URL]],
    ["claims.bounded.tools", [ENV.FEED_URL]],
    ["prs.bounded.tools", [ENV.PRS_FEED_URL]],
    ["desk.bounded.tools", [ENV.FEED_URL, ENV.PRS_FEED_URL, ENV.CI_FEED_URL]],
  ]) {
    for (const path of ["/?x=1", "/board.json?x=1&cb=123"]) {
      calls.length = 0;
      await drive(host, path, { "cache-control": "no-cache", pragma: "no-cache" });
      assert.deepEqual([...calls.map((c) => c.url)].sort(), [...want].sort(), `${host}${path}`);
    }
  }
});

test("a query string is never carried into the fetched URL (#13)", async () => {
  await drive("issues.bounded.tools", "/board.json?cb=1234567890&FEED_URL=https://evil.example/", {});
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, ENV.FEED_URL);
});

// Pin 3 sharpened: worker.test.mjs checks one unknown host. This one checks
// hosts that LOOK like a known surface, because that is what a client would try.
test("a host that only resembles a surface falls to desk, never to that surface (#13)", async () => {
  for (const host of ["claims.evil.example", "issues.bounded.tools.evil.example",
    "prs.bounded.tools.evil.example", "evil-claims.bounded.tools", "unknown.example"]) {
    for (const headers of [{}, { "x-forwarded-host": "claims.bounded.tools" }]) {
      const res = await worker.fetch(new Request(`https://${host}/`, { headers }), ENV);
      assert.match(await res.text(), /<h1>Desk<\/h1>/, host);
    }
  }
});

test("every outbound fetch carries cacheEverything and a finite cacheTtl (#13)", async () => {
  for (const host of HOSTS) {
    calls.length = 0;
    await drive(host, "/", { "cache-control": "no-cache" });
    assert.ok(calls.length > 0, host);
    for (const { url, opts } of calls) {
      assert.equal(opts?.cf?.cacheEverything, true, `${host} ${url} cacheEverything`);
      const ttl = opts?.cf?.cacheTtl;
      assert.equal(typeof ttl, "number", `${host} ${url} cacheTtl is a number`);
      assert.ok(Number.isFinite(ttl) && ttl > 0, `${host} ${url} cacheTtl is finite and positive`);
    }
  }
});
