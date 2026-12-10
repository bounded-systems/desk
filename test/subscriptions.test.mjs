// The store (#37). Its two jobs are being idempotent and refusing what it
// cannot push to — both of which fail quietly if they fail at all.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  subscriptionKey,
  validateSubscription,
  putSubscription,
  listSubscriptions,
  deleteSubscription,
  SUBSCRIPTION_TTL_SECONDS,
} from "../src/subscriptions.js";
import { fakeKv } from "./fake-kv.mjs";

const SUB = {
  endpoint: "https://fcm.googleapis.com/fcm/send/device-one",
  keys: { p256dh: "BPk_public", auth: "authsecret" },
};

test("the key is derived from the endpoint, so re-subscribing overwrites", async () => {
  const a = await subscriptionKey(SUB.endpoint);
  const b = await subscriptionKey(SUB.endpoint);
  assert.equal(a, b);
  assert.notEqual(a, await subscriptionKey("https://fcm.googleapis.com/fcm/send/device-two"));
  assert.match(a, /^sub:[0-9a-f]{64}$/);
  assert.ok(!a.includes("device-one"), "the raw endpoint must not appear in the key");
});

test("the same device subscribing twice is one record", async () => {
  const kv = fakeKv();
  await putSubscription(kv, SUB);
  await putSubscription(kv, SUB);
  assert.equal((await listSubscriptions(kv)).length, 1);
});

// #75 proposal 2. fake-kv does not expire, so this pins the options bag every
// write carries: each store, including a repeat from the same device, sets the
// TTL afresh, which is what renews a device that keeps opening the board.
test("EVERY STORE CARRIES A TTL, and storing again renews it — the store no longer only grows (#75)", async () => {
  const kv = fakeKv();
  const seen = [];
  const spy = { ...kv, put: async (k, v, o) => { seen.push({ k, o }); return kv.put(k, v, o); } };
  await putSubscription(spy, SUB);
  await putSubscription(spy, SUB);
  await putSubscription(spy, { ...SUB, endpoint: "https://fcm.googleapis.com/fcm/send/device-two" });
  assert.equal(seen.length, 3);
  for (const { o } of seen) assert.equal(o?.expirationTtl, SUBSCRIPTION_TTL_SECONDS);
  assert.equal(seen[0].k, seen[1].k, "the repeat is the same record, rewritten with a fresh TTL");
  assert.equal(SUBSCRIPTION_TTL_SECONDS, 90 * 24 * 60 * 60);
  assert.ok(SUBSCRIPTION_TTL_SECONDS >= 60, "KV refuses an expirationTtl under 60 seconds");
});

test("a subscription without keys is refused", () => {
  // On a listed push service, so the refusal is about the keys and not the host.
  assert.match(validateSubscription({ endpoint: SUB.endpoint }).error, /keys/);
  assert.match(validateSubscription({ endpoint: SUB.endpoint, keys: { p256dh: "a" } }).error, /keys/);
  assert.equal(validateSubscription({ ...SUB }).ok, true);
});

// #75. https alone admitted any host: an anonymous POST chose where the fan-out
// would fetch. These are the endpoints a browser really hands out, then the
// shapes a host check gets wrong: a substring, a prefix, userinfo in front of
// the host, a listed host on another port, and the addresses SSRF aims at.
test("ONLY A PUSH SERVICE'S ENDPOINT IS ACCEPTED — https alone admitted any host (#75)", () => {
  for (const endpoint of [
    "https://fcm.googleapis.com/fcm/send/device-one",
    "https://updates.push.services.mozilla.com/wpush/v2/gAAAAABk",
    "https://wns2-par02p.notify.windows.com/w/?token=BQYAAAB",
    "https://web.push.apple.com/QGuQyavXutnMH",
    "https://fcm.googleapis.com:443/fcm/send/device-one",
  ]) {
    assert.equal(validateSubscription({ ...SUB, endpoint }).ok, true, endpoint);
  }
  for (const endpoint of [
    "https://example.invalid/x",
    "https://attacker.example/fcm.googleapis.com/fcm/send/x",
    "https://fcm.googleapis.com.attacker.example/fcm/send/x",
    "https://web.push.apple.com.attacker.example/x",
    "https://fcm.googleapis.com@attacker.example/fcm/send/x",
    "https://someone@fcm.googleapis.com/fcm/send/x",
    "https://fcm.googleapis.com:8443/fcm/send/x",
    "https://googleapis.com/fcm/send/x",
    "https://push.apple.com/x",
    "https://localhost/x",
    "https://127.0.0.1/x",
    "https://[::1]/x",
    "https://169.254.169.254/latest/meta-data/",
  ]) {
    const r = validateSubscription({ ...SUB, endpoint });
    assert.equal(r.ok, false, endpoint);
    assert.match(r.error, /push service/, endpoint);
  }
});

test("a non-https endpoint is refused — it would point the sender at any host", () => {
  const r = validateSubscription({ ...SUB, endpoint: "http://attacker.example/x" });
  assert.equal(r.ok, false);
  assert.match(r.error, /https/);
  assert.equal(validateSubscription({ ...SUB, endpoint: "not a url" }).ok, false);
  assert.equal(validateSubscription(null).ok, false);
});

test("an absurdly long endpoint is refused before it is stored", () => {
  const r = validateSubscription({ ...SUB, endpoint: "https://p.example/" + "x".repeat(2000) });
  assert.equal(r.ok, false);
  assert.match(r.error, /too long/);
});

test("listing pages, so a store larger than one KV page is fully read", async () => {
  const kv = fakeKv(2);
  for (let i = 0; i < 7; i++) {
    await putSubscription(kv, { ...SUB, endpoint: `https://fcm.googleapis.com/fcm/send/d${i}` });
  }
  assert.equal((await listSubscriptions(kv)).length, 7);
});

test("an unparseable record is dropped rather than failing every later send", async () => {
  const kv = fakeKv();
  await putSubscription(kv, SUB);
  await kv.put("sub:" + "0".repeat(64), "{not json");
  assert.equal((await listSubscriptions(kv)).length, 1);
  assert.equal(await kv.get("sub:" + "0".repeat(64)), null, "and is removed");
});

test("delete removes exactly the record named", async () => {
  const kv = fakeKv();
  const key = await putSubscription(kv, SUB);
  await putSubscription(kv, { ...SUB, endpoint: "https://fcm.googleapis.com/fcm/send/other" });
  await deleteSubscription(kv, key);
  const left = await listSubscriptions(kv);
  assert.equal(left.length, 1);
  assert.match(left[0].endpoint, /other$/);
});
