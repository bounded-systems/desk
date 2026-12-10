import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { renderOverview, MONO } from "../src/render.js";

const live = JSON.parse(await readFile(new URL("./board-live.json", import.meta.url), "utf8"));

test("every monospace run on the page uses the one MONO stack", () => {
  const html = renderOverview(live, Date.parse(live.generated_at), 60);
  const stacks = [...html.matchAll(/font-family:\s*([^;}]+)/g)].map((m) => m[1].trim()).filter((f) => /monospace/.test(f));
  assert.ok(stacks.length >= 5, `expected the five code-ish rules, got ${stacks.length}`);
  assert.deepEqual([...new Set(stacks)], [MONO]);
});
