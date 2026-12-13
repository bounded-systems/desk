import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { MeStore, meStore, ME_STORE_NAME } from "../src/me-store.js";
import { listKeys } from "../src/kv.js";

/** ctx.storage.sql over an in-memory SQLite, shaped like the Workers API. */
function fakeCtx() {
  const db = new DatabaseSync(":memory:");
  return {
    storage: {
      sql: {
        exec(q, ...args) {
          const st = db.prepare(q);
          if (/^\s*select/i.test(q)) {
            const rows = st.all(...args);
            return { toArray: () => rows };
          }
          st.run(...args);
          return { toArray: () => [] };
        },
      },
    },
  };
}

/** A namespace binding whose one object is a MeStore, called over fetch like the real stub. */
function fakeNamespace(now) {
  const obj = new MeStore(fakeCtx(), {}, { now });
  const names = [];
  return {
    names,
    idFromName: (n) => (names.push(n), `id:${n}`),
    get: () => ({ fetch: (url, init) => obj.fetch(new Request(url, init)) }),
  };
}

test("a KV or fake binding passes through untouched", () => {
  const kv = { get() {}, put() {}, delete() {}, list() {} };
  assert.equal(meStore(kv), kv);
});

test("the Durable Object answers get, put, delete and list like KV", async () => {
  let t = 1_000_000;
  const ns = fakeNamespace(() => t);
  const s = meStore(ns);
  assert.deepEqual(ns.names, [ME_STORE_NAME]);
  assert.equal(await s.get("a"), null);
  await s.put("me:cred:x:1", "one");
  await s.put("me:cred:x:2", "two");
  await s.put("me:sess:z", "s", { expirationTtl: 60 });
  assert.equal(await s.get("me:cred:x:1"), "one");
  const names = [];
  for await (const k of listKeys(s, "me:cred:x:")) names.push(k.name);
  assert.deepEqual(names, ["me:cred:x:1", "me:cred:x:2"]);
  await s.delete("me:cred:x:1");
  assert.equal(await s.get("me:cred:x:1"), null);
  assert.equal(await s.get("me:sess:z"), "s");
  t += 61_000;
  assert.equal(await s.get("me:sess:z"), null, "expired entries are gone");
});

test("only POST reaches the store", async () => {
  const obj = new MeStore(fakeCtx(), {});
  assert.equal((await obj.fetch(new Request("https://me-store/"))).status, 405);
});
