// When the deploy lane mints SESSION_SECRET (#113). A wrong "absent" rotates
// the key and signs everyone out, so only a list that names its secrets and
// lacks this one counts as absent.
import { test } from "node:test";
import assert from "node:assert/strict";
import { decide } from "../scripts/session-secret.mjs";

const list = (...names) => JSON.stringify(names.map((name) => ({ name, type: "secret_text" })));

test("a Worker with SESSION_SECRET is left alone", () => {
  assert.equal(decide(list("VAPID_PRIVATE_KEY", "SESSION_SECRET")), "present");
});

test("a Worker without it is minted one", () => {
  assert.equal(decide(list("VAPID_PRIVATE_KEY")), "absent");
  assert.equal(decide("[]"), "absent");
});

test("an answer this cannot read is unknown, never absent", () => {
  for (const text of ["", "not json", "{}", "null", '{"name":"SESSION_SECRET"}', '[{"type":"secret_text"}]', "[null]",
    "Listing secrets...\n[]\nmore", "✘ [ERROR] Authentication error [code: 10000]"]) {
    assert.equal(decide(text), "unknown", JSON.stringify(text));
  }
});

test("a banner before the JSON is skipped", () => {
  assert.equal(decide(`\n ⛅️ wrangler 4.50.0\n───────────\n${list("VAPID_PRIVATE_KEY")}\n`), "absent");
  assert.equal(decide(` ⛅️ wrangler 4.50.0\n${list("SESSION_SECRET")}`), "present");
});

test("a name that only contains it does not count", () => {
  assert.equal(decide(list("OLD_SESSION_SECRET", "SESSION_SECRET_2")), "absent");
});
