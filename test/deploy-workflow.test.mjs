// deploy.yml holds id-token/contents/pull-requests/issues write at workflow
// level, so a `${{ }}` expanded INSIDE a run script is shell injection into a
// privileged job. The first step ran for exactly the ref an attacker picks (any
// ref but main), and a git ref name may contain $(...) and backticks.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const text = await readFile(new URL("../.github/workflows/deploy.yml", import.meta.url), "utf8");

// The body of every `run:` block (inline or `|`/`>` scalar), by indentation.
function runBodies(src) {
  const lines = src.split("\n");
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const m = /^(\s*)(- )?run:\s*(.*)$/.exec(lines[i]);
    if (!m) continue;
    // In `- run:` the key sits after the dash, so its siblings (env:, if:,
    // shell:) are two columns deeper than the dash and end the script.
    const indent = m[1].length + (m[2] ? 2 : 0);
    const body = [m[3]];
    for (let j = i + 1; j < lines.length; j++) {
      if (lines[j].trim() !== "" && lines[j].search(/\S/) <= indent) break;
      body.push(lines[j]);
    }
    out.push({ line: i + 1, body: body.join("\n") });
  }
  return out;
}

test("a `- run:` step's env block is not read as part of its script", () => {
  const src = [
    "    steps:",
    "      - run: echo \"$REF\"",
    "        env:",
    "          REF: ${{ github.ref }}",
    "      - name: block",
    "        run: |",
    "          echo one",
    "          echo two",
    "        env:",
    "          SHA: ${{ github.sha }}",
  ].join("\n");
  const blocks = runBodies(src);
  assert.deepEqual(blocks.map((b) => b.body.trim()), ['echo "$REF"', "|\n          echo one\n          echo two"]);
});

test("no run script interpolates a ${{ }} expression; values arrive through env", () => {
  const blocks = runBodies(text);
  assert.ok(blocks.length > 5, "the parser found the run blocks");
  for (const { line, body } of blocks) {
    assert.doesNotMatch(body, /\$\{\{/, `deploy.yml:${line} expands an expression inside a run script`);
  }
});
