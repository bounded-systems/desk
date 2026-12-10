// Keeping an open overview honest (#56, #61): the served /notify.js reloads a
// page that is showing an old board. Run against the real served script, with a
// clock the test moves, so "stale" is a fact about time rather than a grep.
import { test } from "node:test";
import assert from "node:assert/strict";
import worker from "../src/worker.js";
import { bornInstalling, runNotifyJs } from "./browser-stub.mjs";

const ENV = { FEED_URL:"https://feed.example/board.json", PRS_FEED_URL:"https://feed.example/prs.json",
  DESK_LIMIT:"25", VAPID_PUBLIC_KEY:"BExampleTestPublicKeyValue" };
const notifyJs = () => worker.fetch(new Request("https://desk.bounded.tools/notify.js"), ENV).then((r) => r.text());

// #61, the liveness half. Back from an issue or a PR restores this document from
// the back-forward cache: no request, scripts intact, the board as it was. That
// is a pageshow with persisted set, and it is not reliably a visibility change.
test("A PAGE RESTORED FROM THE BACK-FORWARD CACHE reloads once it is older than the edge TTL (#61)", async () => {
  const clock = { t: 1_000_000 };
  const ui = runNotifyJs(await notifyJs(), { permission: "default", reg: bornInstalling(), clock });

  clock.t += 30_000;                                   // back within the edge TTL
  ui.fire("window", "pageshow", { persisted: true });
  assert.equal(ui.reloads(), 0, "a quick back-and-forth inside the TTL does not reload");

  ui.fire("window", "pageshow", { persisted: false }); // an ordinary first show
  clock.t += 60_000;
  ui.fire("window", "pageshow", { persisted: false });
  assert.equal(ui.reloads(), 0, "a pageshow that is not a cache restore is a fresh load already");

  ui.fire("window", "pageshow", { persisted: true });  // 90s after load
  assert.equal(ui.reloads(), 1, "a stale restored page reloads");
});

test("returning to a stale page still reloads on visibilitychange, and a fresh one does not", async () => {
  const clock = { t: 1_000_000 };
  const ui = runNotifyJs(await notifyJs(), { permission: "default", reg: bornInstalling(), clock });
  clock.t += 10_000;
  ui.fire("document", "visibilitychange");
  assert.equal(ui.reloads(), 0);
  clock.t += 60_000;
  ui.fire("document", "visibilitychange");
  assert.equal(ui.reloads(), 1);
});

test("one stale restore that fires both visibilitychange and pageshow reloads once, not twice", async () => {
  // Chrome makes the page visible before it fires pageshow, so both triggers run.
  const clock = { t: 1_000_000 };
  const ui = runNotifyJs(await notifyJs(), { permission: "default", reg: bornInstalling(), clock });
  clock.t += 90_000;
  ui.fire("document", "visibilitychange");
  ui.fire("window", "pageshow", { persisted: true });
  assert.equal(ui.reloads(), 1);
});
