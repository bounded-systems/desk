// desk as a module with instances (src/instance.js): bounded.tools is the default instance,
// and a second instance on another domain renders nothing that names bounded.tools.
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import worker, { READ_ONLY_REFUSED } from "../src/worker.js";
import { DEFAULTS, fromEnv, instance, reset } from "../src/instance.js";

const now = new Date().toISOString();
const BOARD = {
  feed: "person-desk-public",
  generated_at: now,
  items: [
    { repo: "someone/tool", number: 1, title: "pick me up", url: "https://e/1",
      type: "Issue", claimed: false, issue_state: "OPEN", labels: [], fields: { Status: "Todo", Score: 9 } },
    { repo: "someone/tool", number: 2, title: "someone is on this one", url: "https://e/2",
      type: "Issue", claimed: true, issue_state: "OPEN", labels: [], fields: { Status: "In Progress", Score: 4 } },
  ],
};
const PRS = {
  feed: "person-desk-prs-public",
  generated_at: now,
  items: [{ repo: "someone/tool", number: 7, title: "a change", url: "https://e/7", labels: [], claimed: false }],
};

const PERSON = {
  FEED_URL: "https://feed.example/board.json",
  PRS_FEED_URL: "https://feed.example/prs.json",
  DESK_HOST: "desk.person.example",
  ISSUES_HOST: "",
  CLAIMS_HOST: "",
  PRS_HOST: "",
  DESK_NAME: "Desk",
  DESK_OWNER: "Someone",
  DESK_REPO_PREFIX: "someone/",
  FEED_NAME: "person-desk-public",
  PRS_FEED_NAME: "person-desk-prs-public",
  DESK_REPO_HEALTH: "0",
  SECURITY_CONTACT: "https://github.com/someone/desk-instance/security/advisories/new",
  SECURITY_POLICY: "https://github.com/someone/desk-instance/blob/main/SECURITY.md",
  DESK_READ_ONLY: "1",
};

let realFetch;
beforeEach(() => {
  realFetch = globalThis.fetch;
  globalThis.fetch = async (url) =>
    new Response(JSON.stringify(url === PERSON.FEED_URL ? BOARD : PRS), {
      status: 200, headers: { "content-type": "application/json" },
    });
});
afterEach(() => { globalThis.fetch = realFetch; reset(); });

const get = (path, env = PERSON, host = "desk.person.example", init) =>
  worker.fetch(new Request(`https://${host}${path}`, init), env);

test("no instance vars is exactly the bounded.tools instance", () => {
  assert.deepEqual(fromEnv({}), DEFAULTS);
  assert.deepEqual(fromEnv({ FEED_URL: "x", DESK_LIMIT: "25" }), DEFAULTS);
  assert.deepEqual(instance(), DEFAULTS);
});

test("a host set to empty is not served; other values are trimmed and lowercased", () => {
  const i = fromEnv({ ISSUES_HOST: "", DESK_HOST: " Desk.Person.Example " });
  assert.equal(i.hosts.issues, null);
  assert.equal(i.hosts.desk, "desk.person.example");
  assert.equal(i.hosts.claims, DEFAULTS.hosts.claims);
});

test("another instance's front door names no bounded.tools host", async () => {
  const res = await get("/");
  const body = await res.text();
  assert.equal(res.status, 200, body.slice(0, 400));
  assert.ok(body.includes("pick me up"), "the instance's own rows render");
  assert.ok(!/bounded\.tools/.test(body), "nothing on the page points at bounded.tools");
  assert.ok(!body.includes("Bounded Systems"));
  assert.ok(!body.includes("/notify.js"), "a read-only instance offers no notifications");
});

test("another instance's security.txt and manifest are its own", async () => {
  const txt = await (await get("/.well-known/security.txt")).text();
  assert.ok(txt.includes(`Contact: ${PERSON.SECURITY_CONTACT}`));
  assert.ok(txt.includes(`Policy: ${PERSON.SECURITY_POLICY}`));
  assert.ok(!/bounded/.test(txt));
  const manifest = await (await get("/manifest.webmanifest")).json();
  assert.equal(manifest.name, "Desk — Someone");
});

test("the instance's feed names are required: another instance's feed fails closed", async () => {
  globalThis.fetch = async (url) =>
    new Response(JSON.stringify(url === PERSON.FEED_URL ? { ...BOARD, feed: "front-desk-public" } : PRS), {
      status: 200, headers: { "content-type": "application/json" },
    });
  const res = await get("/");
  assert.ok(res.status >= 500, `expected a 5xx, got ${res.status}`);
  assert.ok(!(await res.text()).includes("pick me up"));
});

test("a read-only instance refuses the writes and the login-gated reads", async () => {
  for (const [method, path] of [
    ["POST", "/subscribe"], ["POST", "/approval"], ["POST", "/notify"], ["POST", "/human"],
    ["POST", "/human/abc/answer"], ["POST", "/login/start"],
    ["GET", "/pending"], ["GET", "/queue"], ["GET", "/queue.json"], ["GET", "/notify.js"],
    ["GET", "/human"], ["GET", "/human.json"], ["GET", "/human/abc"],
  ]) {
    const res = await get(path, PERSON, "desk.person.example", { method });
    assert.equal(res.status, 404, `${method} ${path}`);
  }
  assert.equal((await get("/healthz")).status, 200);
  assert.equal(READ_ONLY_REFUSED("POST", "/csp-report"), false, "CSP reports stay accepted");
});

test("the bounded.tools instance is not read-only", async () => {
  assert.equal(DEFAULTS.readOnly, false);
  assert.equal(fromEnv({ DESK_READ_ONLY: "0" }).readOnly, false);
  assert.equal(fromEnv({ DESK_READ_ONLY: "1" }).readOnly, true);
  assert.equal(DEFAULTS.repoHealth, true);
  assert.equal(fromEnv({ DESK_REPO_HEALTH: "0" }).repoHealth, false);
  assert.equal(DEFAULTS.board, true);
  assert.equal(fromEnv({ DESK_BOARD: "0" }).board, false);
  assert.equal(DEFAULTS.private, false);
  assert.equal(fromEnv({ DESK_PRIVATE: "1" }).private, true);
});

test("an instance with no board shows its PRs and never reads FEED_URL", async () => {
  const asked = [];
  globalThis.fetch = async (url) => {
    asked.push(String(url));
    return new Response(JSON.stringify(PRS), { status: 200, headers: { "content-type": "application/json" } });
  };
  const env = { ...PERSON, DESK_BOARD: "0", FEED_URL: "" };
  const res = await get("/board.json", env);
  assert.equal(res.status, 200);
  const overview = await res.json();
  assert.deepEqual(overview.sections.map((s) => s.key), ["prs"]);
  assert.ok(!asked.some((u) => u.includes("board")), "the board feed is not fetched");
  const page = await get("/", env);
  assert.equal(page.status, 200);
  assert.ok((await page.text()).includes("a change"));
});

test("a private instance lets no shared cache keep a page", async () => {
  const env = { ...PERSON, DESK_PRIVATE: "1" };
  for (const path of ["/", "/board.json"]) {
    const res = await get(path, env);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("cache-control"), "private, no-store", path);
  }
  const open = await get("/");
  assert.match(open.headers.get("cache-control"), /^public, max-age=/);
});
