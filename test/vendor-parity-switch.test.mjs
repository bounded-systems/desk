// The parity half of vendor-pin.test.mjs must be able to FAIL. It used to read a
// hard-coded /home/user/infra/... path that exists on no runner and no dev
// machine, and assert that the path was absent — green for ever, parity never
// compared. These run that file as a child with the path it now takes from the
// environment, and check each outcome is the one it claims.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, copyFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const suite = fileURLToPath(new URL("./vendor-pin.test.mjs", import.meta.url));
const vendored = fileURLToPath(new URL("../src/vendor/webauthn.mjs", import.meta.url));

function run(keeperPath) {
  const env = { ...process.env };
  // A child started under a running test inherits this and reports to the
  // parent instead of deciding its own exit code.
  delete env.NODE_TEST_CONTEXT;
  delete env.KEEPER_WEBAUTHN_PATH;
  if (keeperPath !== undefined) env.KEEPER_WEBAUTHN_PATH = keeperPath;
  const r = spawnSync(process.execPath, ["--test", "--test-reporter=tap", suite], { env, encoding: "utf8" });
  return { code: r.status, out: r.stdout };
}

test("a keeper copy that differs by one byte is a red suite", () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-parity-"));
  const other = join(dir, "webauthn.mjs");
  copyFileSync(vendored, other);
  writeFileSync(other, "\n", { flag: "a" });
  const r = run(other);
  assert.notEqual(r.code, 0, "a drifted keeper copy must fail");
  assert.match(r.out, /not ok \d+ - the copy is byte-identical to the keeper's/);
});

test("an identical keeper copy is green, and the test that ran says so", () => {
  const r = run(vendored);
  assert.equal(r.code, 0);
  assert.match(r.out, /^ok \d+ - the copy is byte-identical to the keeper's/m);
});

test("a path that was given and is not there is red, not a quiet pass", () => {
  const r = run(join(tmpdir(), "desk-parity-no-such-dir", "webauthn.mjs"));
  assert.notEqual(r.code, 0);
});

test("with no path the parity check is a SKIP, counted as one, never a pass", () => {
  const r = run(undefined);
  assert.equal(r.code, 0);
  assert.match(r.out, /byte-identical to the keeper's.* # SKIP/);
});
