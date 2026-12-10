import { test } from "node:test";
import assert from "node:assert/strict";
import { listKeys } from "../src/kv.js";

// A KV stand-in that pages the way Cloudflare's does: `limit` keys per call,
// a cursor while more remain, and list_complete on the last page.
function pagedKv(names, limit) {
  const calls = [];
  return {
    calls,
    async list({ prefix, cursor }) {
      calls.push(cursor ?? null);
      const all = names.filter((n) => n.startsWith(prefix));
      const at = cursor ? Number(cursor) : 0;
      const keys = all.slice(at, at + limit).map((name) => ({ name }));
      const end = at + limit >= all.length;
      return end ? { keys, list_complete: true } : { keys, list_complete: false, cursor: String(at + limit) };
    },
  };
}

test("every key under the prefix comes back, across pages, and nothing outside it", async () => {
  const names = [...Array.from({ length: 7 }, (_, i) => `q:${i}`), "other:1"];
  const kv = pagedKv(names, 3);
  const seen = [];
  for await (const { name } of listKeys(kv, "q:")) seen.push(name);
  assert.deepEqual(seen, names.slice(0, 7));
  assert.deepEqual(kv.calls, [null, "3", "6"]);
});

test("a caller that stops early stops the paging", async () => {
  const kv = pagedKv(Array.from({ length: 9 }, (_, i) => `q:${i}`), 3);
  for await (const { name } of listKeys(kv, "q:")) if (name === "q:1") break;
  assert.deepEqual(kv.calls, [null]);
});

test("an empty prefix is one call and no keys", async () => {
  const kv = pagedKv([], 3);
  const seen = [];
  for await (const k of listKeys(kv, "q:")) seen.push(k);
  assert.deepEqual(seen, []);
  assert.equal(kv.calls.length, 1);
});
