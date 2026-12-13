// scripts/serve-local.mjs: the same Worker behind node:http, reading feeds from files.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { handler, withFileFeeds } from "../scripts/serve-local.mjs";
import { reset } from "../src/instance.js";

const realFetch = globalThis.fetch;
after(() => { globalThis.fetch = realFetch; reset(); });

const dir = await mkdtemp(join(tmpdir(), "desk-serve-"));
const prsPath = join(dir, "prs.json");
await writeFile(prsPath, JSON.stringify({
  feed: "tailnet-desk-prs",
  generated_at: new Date().toISOString(),
  items: [{ repo: "someone/tool", number: 7, title: "a local change", url: "https://e/7", labels: [] }],
}));

const env = {
  DESK_HOST: "desk.tailnet.example",
  ISSUES_HOST: "", CLAIMS_HOST: "", PRS_HOST: "",
  DESK_NAME: "Desk", DESK_OWNER: "Someone", DESK_REPO_PREFIX: "",
  FEED_NAME: "tailnet-desk", PRS_FEED_NAME: "tailnet-desk-prs",
  PRS_FEED_URL: pathToFileURL(prsPath).href,
  DESK_BOARD: "0", DESK_REPO_HEALTH: "0", DESK_PRIVATE: "1", DESK_READ_ONLY: "1",
  SECURITY_CONTACT: "https://e/security", SECURITY_POLICY: "https://e/policy",
};

async function request(path, feedsEnv = env) {
  globalThis.fetch = withFileFeeds(realFetch);
  const server = http.createServer(handler(feedsEnv));
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  try {
    const { port } = server.address();
    return await new Promise((resolve, reject) => {
      http.get({ host: "127.0.0.1", port, path, headers: { host: "desk.tailnet.example" } }, (res) => {
        let body = "";
        res.on("data", (c) => (body += c));
        res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body }));
      }).on("error", reject);
    });
  } finally {
    server.close();
  }
}

test("a file: feed is read from disk and rendered by the Worker", async () => {
  const res = await request("/board.json");
  assert.equal(res.status, 200, res.body.slice(0, 400));
  const overview = JSON.parse(res.body);
  assert.deepEqual(overview.sections.map((s) => s.key), ["prs"]);
  assert.equal(overview.sections[0].items[0].title, "a local change");
  assert.equal(res.headers["cache-control"], "private, no-store");
});

test("a missing feed file fails the section closed, it does not crash the server", async () => {
  const res = await request("/board.json", { ...env, PRS_FEED_URL: pathToFileURL(join(dir, "gone.json")).href });
  assert.equal(res.status, 502);
  assert.match(res.body, /feed responded 404/);
});

test("any other URL still goes to the network fetch", async () => {
  const seen = [];
  const f = withFileFeeds(async (u) => { seen.push(u); return new Response("{}"); });
  await f("https://feed.example/x.json");
  assert.deepEqual(seen, ["https://feed.example/x.json"]);
});
