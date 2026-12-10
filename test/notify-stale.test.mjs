import { test } from "node:test";
import assert from "node:assert/strict";
import worker from "../src/worker.js";
import { runClick } from "./browser-stub.mjs";

// A shown notification outlives its ceremony (#71): the tap asks the queue
// whether the approval it names is still outstanding.

const ENV = { FEED_URL: "https://feed.example/board.json", PRS_FEED_URL: "https://feed.example/prs.json",
  DESK_LIMIT: "25", VAPID_PUBLIC_KEY: "BExampleTestPublicKeyValue" };
const swJs = () => worker.fetch(new Request("https://desk.bounded.tools/sw.js"), ENV).then((r) => r.text());

const LIVE = "https://keeper.bounded.tools/a/live-ceremony";
const SPENT = "https://keeper.bounded.tools/a/spent-ceremony";
const queue = (...urls) => ({ kind: "queue", approvals: urls.map((url) => ({ title: "t", body: "b", url })) });

test("an approval the queue still lists opens at the keeper", async () => {
  const r = await runClick(await swJs(), { url: LIVE, queue: queue(SPENT + "-other", LIVE) });
  assert.deepEqual(r.opened, [LIVE]);
  assert.deepEqual(r.fetched, ["/queue.json"]);
});

test("an approval the queue no longer lists opens the queue, not a spent keeper link (#71)", async () => {
  const r = await runClick(await swJs(), { url: SPENT, queue: queue(LIVE) });
  assert.deepEqual(r.opened, ["/queue"]);
});

test("an empty queue opens the queue", async () => {
  const r = await runClick(await swJs(), { url: SPENT, queue: queue() });
  assert.deepEqual(r.opened, ["/queue"]);
});

test("a queue that cannot be read decides nothing: the keeper link opens as before", async () => {
  // Offline, signed out, or refused: a live approval must never be hidden by a
  // failed read, and the keeper refuses a spent link in its own words.
  for (const opts of [{ throws: true }, { queue: 401 }, { queue: 503 }, { queue: { kind: "closed", error: "x" } }]) {
    const r = await runClick(await swJs(), { url: LIVE, ...opts });
    assert.deepEqual(r.opened, [LIVE], JSON.stringify(opts));
  }
});

test("an on-origin notification still focuses an open window and asks nothing", async () => {
  let focused = 0;
  const r = await runClick(await swJs(), { url: "/", windows: [{ focus: () => { focused++; } }] });
  assert.equal(focused, 1);
  assert.deepEqual(r.opened, []);
  assert.deepEqual(r.fetched, []);
});

test("a desk url given in full focuses an open window too", async () => {
  let focused = 0;
  const r = await runClick(await swJs(), { url: "https://desk.bounded.tools/queue", windows: [{ focus: () => { focused++; } }] });
  assert.equal(focused, 1);
  assert.deepEqual(r.opened, []);
});

test("a host that only starts like desk's origin is somewhere else: it opens, it does not focus", async () => {
  let focused = 0;
  const evil = "https://desk.bounded.tools.evil.example/a/x";
  const r = await runClick(await swJs(), { url: evil, queue: queue(evil), windows: [{ focus: () => { focused++; } }] });
  assert.equal(focused, 0);
  assert.deepEqual(r.opened, [evil]);
});
