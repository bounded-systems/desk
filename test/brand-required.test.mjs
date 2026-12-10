// THE BRAND DRIFT CHECKS HAVE TO RUN IN CI, AND THEY DID NOT.
//
// tokens.js and icons.test.mjs both say a brand bump "cannot land silently"
// because a test compares what is committed with @bounded-systems/brand. Those
// five tests skip when the package is not installed, and the standard workflow's
// test lane runs setup-node and then the test command: it installs nothing. So
// on every PR they were five skips under a green tick.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { withoutBrand } from "./brand.mjs";

test("the PR test command installs the lockfile and requires the brand package", async () => {
  const y = await readFile(new URL("../.github/workflows/standard.yml", import.meta.url), "utf8");
  const m = /^\s*test-command:\s*"([^"]+)"\s*$/m.exec(y);
  assert.ok(m, "standard.yml passes a test-command");
  const [install, run] = m[1].split("&&").map((s) => s.trim());
  assert.match(install ?? "", /^npm ci\b/, "dependencies are installed before the tests run");
  assert.match(run ?? "", /^BRAND_REQUIRED=1 node --test test\/\*\.test\.mjs$/);
});

test("where the brand package is required, its absence fails the test instead of skipping it", () => {
  let skipped = null;
  const t = { skip: (why) => { skipped = why; } };
  assert.throws(() => withoutBrand(t, { BRAND_REQUIRED: "1" }), /BRAND_REQUIRED.*not installed/);
  assert.equal(skipped, null);
  withoutBrand(t, {});
  assert.match(skipped, /not installed/);
});
