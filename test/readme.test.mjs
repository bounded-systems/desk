// THE README'S TWO TABLES ARE CHECKED AGAINST THE CODE.
//
// They said "every host serves the same three paths" and listed four settings
// while the Worker served some twenty routes and read eleven. Nothing compared
// them, so each feature landed without its line. This reads the route literals
// and the `env.X` reads out of src/ and requires the README to name each one.
// It cannot check that a description is TRUE — only that a route or a setting
// cannot be added without the README being opened.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";

const root = new URL("../", import.meta.url);
const readme = await readFile(new URL("README.md", root), "utf8");
const srcFiles = (await readdir(new URL("src/", root))).filter((f) => f.endsWith(".js"));
const src = Object.fromEntries(
  await Promise.all(srcFiles.map(async (f) => [f, await readFile(new URL(`src/${f}`, root), "utf8")])),
);
// Comments stripped: the source explains routes it does not serve.
const code = (s) => s.split("\n").filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join("\n");

const section = (heading) => {
  const start = readme.indexOf(`\n## ${heading}\n`);
  assert.notEqual(start, -1, `README has a "${heading}" section`);
  const next = readme.indexOf("\n## ", start + 1);
  return readme.slice(start, next === -1 ? undefined : next);
};

test("every path the Worker routes is in the README's Paths section", () => {
  const worker = code(src["worker.js"]);
  const paths = new Set([...worker.matchAll(/url\.pathname === "([^"]+)"/g)].map((m) => m[1]));
  // The routes matched by pattern rather than by literal.
  const login = /RE_LOGIN = \/\^\\\/login\\\/\(([^)]+)\)\$\//.exec(worker);
  assert.ok(login, "RE_LOGIN is still an explicit list");
  for (const which of login[1].split("|")) paths.add(`/login/${which.replaceAll("\\", "")}`);
  for (const p of ["/human/<id>", "/human/<id>/answer", "/human.json", "/icon-<size>.png"]) paths.add(p);
  assert.ok(paths.size >= 25, `found the routes (${paths.size})`);

  const doc = section("Paths");
  const missing = [...paths].filter((p) => !doc.includes("`" + p + "`")).sort();
  assert.deepEqual(missing, [], "routes the Worker serves that the README does not name");
});

test("every setting the Worker reads is in the README's Configuration section", () => {
  const names = new Set();
  for (const s of Object.values(src)) {
    for (const m of code(s).matchAll(/\benv\.([A-Z][A-Z0-9_]+)\b/g)) names.add(m[1]);
    // The host overrides and feed vars are read by name (`env[h.env]`, `env[feedVar]`).
    for (const m of code(s).matchAll(/"([A-Z]+_(?:HOST|FEED_URL))"/g)) names.add(m[1]);
  }
  assert.ok(names.has("SESSION_SECRET") && names.has("ISSUES_HOST") && names.has("CI_FEED_URL"), "the scan sees all three kinds of read");

  const doc = section("Configuration");
  const missing = [...names].filter((n) => !doc.includes("`" + n + "`")).sort();
  assert.deepEqual(missing, [], "settings the Worker reads that the README does not name");
});
