#!/usr/bin/env node
// A PR feed from GitHub search, for an instance with no project board (DESK_BOARD=0).
//
// front-desk-feed's PR feed is read off the org board; an owner without one has no PR
// rows to show. This writes the same shape selectPrs() reads, from one or more search
// queries, under the instance's own feed name, so a desk that is pointed at the wrong
// feed still fails closed.
//
// Environment:
//   DESK_PRS_QUERIES   search qualifiers, one query per line, e.g.
//                      "is:pr is:open author:someone archived:false". Required.
//   PRS_FEED_NAME      the feed name written; the desk instance's own PRS_FEED_NAME. Required.
//   DESK_PRS_OUT       file to write (atomically: a reader never sees a partial file). Required.
//   DESK_GITHUB_API    API base (default https://api.github.com): a caching proxy may stand in.
//   DESK_GITHUB_API_HEADER, DESK_GITHUB_API_KEY_FILE
//                      a header name and a file holding its value, sent on every call
//                      (a local proxy's key). Read at each run: the key may rotate.
//   DESK_PRS_PUBLIC_ONLY=1
//                      add is:public to every query, and refuse to write if any row's
//                      repository is not public (the search item says so positively).
// A failed run writes nothing: the last good file stays, stale, never empty.
import { readFile, rename, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";

const PER_PAGE = 100;
const MAX_PAGES = 5;

export function queriesFrom(text, publicOnly) {
  return String(text ?? "")
    .split("\n")
    .map((q) => q.trim())
    .filter(Boolean)
    .map((q) => (publicOnly && !/\bis:public\b/.test(q) ? `${q} is:public` : q));
}

/** One search result item → one feed row. */
export function rowOf(item) {
  const repo = String(item.repository_url ?? "").replace(/^.*\/repos\//, "");
  return {
    repo,
    number: item.number,
    title: item.title,
    url: item.html_url,
    labels: (item.labels ?? []).map((l) => (typeof l === "string" ? l : l.name)),
    draft: item.draft === true,
    updated_at: item.updated_at,
  };
}

export async function search(q, { api, headers, fetchImpl = fetch }) {
  const items = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const url = `${api}/search/issues?q=${encodeURIComponent(q)}&per_page=${PER_PAGE}&page=${page}`;
    const res = await fetchImpl(url, { headers });
    if (!res.ok) throw new Error(`search '${q}': HTTP ${res.status}`);
    const body = await res.json();
    items.push(...(body.items ?? []));
    if ((body.items ?? []).length < PER_PAGE || items.length >= body.total_count) break;
  }
  return items;
}

/** The whole feed, deduplicated across queries and sorted like selectPrs sorts. */
export async function build({ queries, feed, api, headers, publicOnly, fetchImpl, now = new Date() }) {
  const byUrl = new Map();
  for (const q of queries) {
    for (const item of await search(q, { api, headers, fetchImpl })) {
      if (!item.pull_request) continue;
      // is:public on every query is the guarantee; a row that still SAYS it is private
      // means the guarantee broke, so nothing is written at all.
      if (publicOnly && (item.repository?.private === true || item.private === true)) {
        throw new Error(`refusing to write: ${item.html_url} is in a private repository`);
      }
      byUrl.set(item.html_url, rowOf(item));
    }
  }
  const items = [...byUrl.values()].sort((a, b) =>
    a.repo === b.repo ? b.number - a.number : a.repo.localeCompare(b.repo));
  return { feed, generated_at: now.toISOString(), source: "github search", queries, items };
}

async function main(env = process.env) {
  const need = (k) => {
    if (!env[k]) { console.error(`search-prs: ${k} is not set`); process.exit(2); }
    return env[k];
  };
  const publicOnly = env.DESK_PRS_PUBLIC_ONLY === "1";
  const queries = queriesFrom(need("DESK_PRS_QUERIES"), publicOnly);
  const feed = need("PRS_FEED_NAME");
  const out = need("DESK_PRS_OUT");
  const headers = { accept: "application/vnd.github+json", "user-agent": "bounded-systems-desk" };
  if (env.DESK_GITHUB_API_HEADER && env.DESK_GITHUB_API_KEY_FILE) {
    headers[env.DESK_GITHUB_API_HEADER] = (await readFile(env.DESK_GITHUB_API_KEY_FILE, "utf8")).trim();
  }
  const api = (env.DESK_GITHUB_API || "https://api.github.com").replace(/\/$/, "");
  const result = await build({ queries, feed, api, headers, publicOnly });
  const tmp = `${out}.tmp-${process.pid}`;
  await writeFile(tmp, JSON.stringify(result, null, 2) + "\n", { mode: 0o600 });
  await rename(tmp, out);
  console.log(`search-prs: wrote ${out} (${result.items.length} PRs, ${queries.length} queries)`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().catch((e) => { console.error(`search-prs: ${e.message}`); process.exit(1); });
}
