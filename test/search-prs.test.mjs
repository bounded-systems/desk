// scripts/search-prs.mjs: a PR feed from GitHub search, in the shape selectPrs reads.
import { test } from "node:test";
import assert from "node:assert/strict";
import { build, queriesFrom, rowOf } from "../scripts/search-prs.mjs";
import { selectPrs } from "../src/select.js";
import { configure, reset } from "../src/instance.js";

const pr = (repo, number, extra = {}) => ({
  repository_url: `https://api.github.com/repos/${repo}`,
  number, title: `pr ${number}`, html_url: `https://github.com/${repo}/pull/${number}`,
  labels: [{ name: "x" }], pull_request: {}, updated_at: "2026-12-13T00:00:00Z", ...extra,
});
const fakeFetch = (pages) => async (url) => {
  const q = new URL(url).searchParams.get("q");
  const items = pages[q] ?? [];
  return new Response(JSON.stringify({ total_count: items.length, items }), { status: 200 });
};

test("queries: one per line; public-only adds is:public once", () => {
  assert.deepEqual(queriesFrom("a\n\n b \n", false), ["a", "b"]);
  assert.deepEqual(queriesFrom("a\nb is:public", true), ["a is:public", "b is:public"]);
});

test("rows carry repo, number, title, url and label names", () => {
  assert.deepEqual(rowOf(pr("o/r", 3)).repo, "o/r");
  assert.deepEqual(rowOf(pr("o/r", 3)).labels, ["x"]);
});

test("the feed deduplicates across queries, drops issues, and selectPrs reads it", async () => {
  const feed = await build({
    queries: ["q1", "q2"], feed: "tailnet-desk-prs", api: "https://api.example", headers: {},
    fetchImpl: fakeFetch({ q1: [pr("o/b", 1), pr("o/a", 2)], q2: [pr("o/a", 2), { ...pr("o/a", 9), pull_request: undefined }] }),
  });
  assert.deepEqual(feed.items.map((i) => `${i.repo}#${i.number}`), ["o/a#2", "o/b#1"]);
  configure({ PRS_FEED_NAME: "tailnet-desk-prs" });
  try {
    assert.equal(selectPrs(feed).count, 2);
  } finally {
    reset();
  }
});

test("public-only refuses to write when a row says its repository is private", async () => {
  await assert.rejects(
    build({
      queries: queriesFrom("q", true), feed: "f", api: "https://api.example", headers: {}, publicOnly: true,
      fetchImpl: fakeFetch({ "q is:public": [pr("o/secret", 1, { repository: { private: true } })] }),
    }),
    /private repository/,
  );
});

test("a refused search fails the run rather than writing a partial feed", async () => {
  await assert.rejects(
    build({ queries: ["q"], feed: "f", api: "https://api.example", headers: {},
      fetchImpl: async () => new Response("no", { status: 403 }) }),
    /HTTP 403/,
  );
});
