// /me (src/me.js): one person's private view on a public instance.
//
// The verifier is NOT mocked: test/authenticator.mjs makes real ES256 WebAuthn
// bytes and the vendored module checks them. GitHub is the one thing stubbed. It
// is another service over HTTP, and each stub says what the real one would answer.
import { test } from "node:test";
import assert from "node:assert/strict";
import worker from "../src/worker.js";
import { fakeKv } from "./fake-kv.mjs";
import { makeAuthenticator } from "./authenticator.mjs";
import { handleMe, OWNERS, PRIVATE_QUERY, RP_IDS, SESSION_COOKIE, STATE_COOKIE } from "../src/me.js";
import { configure, reset } from "../src/instance.js";

const HOST = "desk.robertdelanghe.dev";
const ORIGIN = `https://${HOST}`;
const OWNER = OWNERS[HOST];

const ENROL = "claim-ticket-7Hq2";
const ENV = (extra = {}) => ({
  DESK_NAME: "Desk",
  DESK_OWNER: "Robert DeLanghe",
  DESK_HOST: HOST,
  ISSUES_HOST: "",
  CLAIMS_HOST: "",
  PRS_HOST: "",
  DESK_REPO_PREFIX: "bdelanghe/",
  DESK_BOARD: "0",
  DESK_REPO_HEALTH: "0",
  DESK_READ_ONLY: "1",
  PRS_FEED_NAME: "robertdelanghe-desk-prs",
  PRS_FEED_URL: "https://feed.example/prs.json",
  DESK_LOGIN: "github-app",
  ME: fakeKv(),
  ME_SESSION_SECRET: "s".repeat(48),
  GITHUB_APP_CLIENT_ID: "Iv23test",
  GITHUB_APP_CLIENT_SECRET: "secret",
  ME_ENROL_CODE: ENROL,
  ME_ENROL_ISSUED_AT: String(Date.now()),
  ...extra,
});

/** A GitHub stand-in. `who` is the account the code signs in as. */
function github({ who = OWNER.id, installedOn = OWNER.id, rows = [] } = {}) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const u = String(url);
    calls.push({ url: u, init });
    if (u === "https://github.com/login/oauth/access_token") {
      return Response.json({ access_token: "ghu_test", expires_in: 28800 });
    }
    if (u === "https://api.github.com/user") return Response.json({ id: who, login: "someone" });
    if (u.startsWith("https://api.github.com/user/installations")) {
      return Response.json({
        total_count: installedOn === null ? 0 : 1,
        installations: installedOn === null ? [] : [{ id: 77, target_type: "User", account: { id: installedOn } }],
      });
    }
    if (u.startsWith("https://api.github.com/search/issues")) return Response.json({ items: rows });
    throw new Error(`unexpected fetch ${u}`);
  };
  return { fetchImpl, calls };
}

const cookieFrom = (res, name) => {
  for (const c of res.headers.getSetCookie()) if (c.startsWith(`${name}=`)) return c.slice(name.length + 1).split(";")[0];
  return null;
};

async function signInWithGithub(env, gh) {
  configure(env);
  const start = await handleMe(new Request(`${ORIGIN}/me/github`), env, { fetchImpl: gh.fetchImpl });
  assert.equal(start.status, 303);
  const state = new URL(start.headers.get("location")).searchParams.get("state");
  assert.equal(cookieFrom(start, STATE_COOKIE), state);
  const cb = await handleMe(
    new Request(`${ORIGIN}/me/github/callback?code=abc&state=${state}`, { headers: { cookie: `${STATE_COOKIE}=${state}` } }),
    env,
    { fetchImpl: gh.fetchImpl },
  );
  return cb;
}

const post = (path, cookie, body, origin = ORIGIN) =>
  new Request(`${ORIGIN}${path}`, {
    method: "POST",
    headers: { cookie: `${SESSION_COOKIE}=${cookie}`, origin, "content-type": "application/json" },
    body: JSON.stringify(body || {}),
  });

async function passkey(env, cookie, auth, enrolCode = ENROL) {
  const s = await (await handleMe(post("/me/passkey/start", cookie, { enrolCode }), env)).json();
  if (!s.ceremonyId) return Response.json(s, { status: 403 });
  const made = s.mode === "create" ? await auth.register(s.challenge) : await auth.assert(s.challenge);
  return handleMe(post("/me/passkey/finish", cookie, { ceremonyId: s.ceremonyId, ...made }), env);
}

test("the literal maps name the public instance, and the owner by numeric id", () => {
  assert.equal(RP_IDS[HOST], HOST);
  assert.equal(OWNER.id, 1240090);
  assert.match(PRIVATE_QUERY("bdelanghe"), /-org:empathic/);
});

test("off unless DESK_LOGIN=github-app, on the instance host exactly", async () => {
  for (const [env, url] of [
    [ENV({ DESK_LOGIN: undefined }), `${ORIGIN}/me`],
    [ENV(), "https://robertdelanghe-desk.example.workers.dev/me"],
    [ENV({ DESK_HOST: "desk.bounded.tools" }), "https://desk.bounded.tools/me"],
  ]) {
    configure(env);
    const res = await worker.fetch(new Request(url), env);
    assert.equal(res.status, 404, url);
  }
  reset();
});

test("an unconfigured deploy refuses with 503, never a degraded sign-in", async () => {
  const env = ENV({ GITHUB_APP_CLIENT_SECRET: "" });
  configure(env);
  const res = await handleMe(new Request(`${ORIGIN}/me`), env);
  assert.equal(res.status, 503);
  reset();
});

test("/me sends private, no-store on every answer", async () => {
  const env = ENV();
  configure(env);
  const res = await worker.fetch(new Request(`${ORIGIN}/me`), env);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("cache-control"), "private, no-store");
  assert.equal(res.headers.get("vary"), "cookie");
  reset();
});

test("GitHub sign-in: someone else's account is refused", async () => {
  const env = ENV();
  const res = await signInWithGithub(env, github({ who: 999 }));
  assert.equal(res.status, 403);
  assert.equal(cookieFrom(res, SESSION_COOKIE), null);
  reset();
});

test("GitHub sign-in: the owner without the App installed on their account is refused", async () => {
  for (const installedOn of [null, 4242]) {
    const env = ENV();
    const res = await signInWithGithub(env, github({ installedOn }));
    assert.equal(res.status, 403, String(installedOn));
    assert.equal(cookieFrom(res, SESSION_COOKIE), null);
  }
  reset();
});

test("GitHub sign-in: a state not bound to this browser is refused", async () => {
  const env = ENV();
  configure(env);
  const start = await handleMe(new Request(`${ORIGIN}/me/github`), env);
  const state = new URL(start.headers.get("location")).searchParams.get("state");
  const res = await handleMe(new Request(`${ORIGIN}/me/github/callback?code=abc&state=${state}`), env, { fetchImpl: github().fetchImpl });
  assert.equal(res.status, 403);
  reset();
});

test("GitHub alone does not show the rows: the passkey is the second factor", async () => {
  const env = ENV();
  const gh = github({ rows: [{ repository_url: "https://api.github.com/repos/bdelanghe/secret", number: 1, title: "x", html_url: "h" }] });
  const cb = await signInWithGithub(env, gh);
  assert.equal(cb.status, 303);
  const cookie = cookieFrom(cb, SESSION_COOKIE);
  assert.ok(cookie);
  const res = await handleMe(new Request(`${ORIGIN}/me`, { headers: { cookie: `${SESSION_COOKIE}=${cookie}` } }), env, { fetchImpl: gh.fetchImpl });
  const body = await res.text();
  assert.match(body, /Use passkey/);
  assert.doesNotMatch(body, /bdelanghe\/secret/);
  assert.equal(gh.calls.filter((c) => c.url.includes("/search/")).length, 0);
  reset();
});

test("enrol a passkey after GitHub, then the rows come per request with the visitor's token, uncached", async () => {
  const env = ENV();
  const gh = github({ rows: [{ repository_url: "https://api.github.com/repos/bdelanghe/secret", number: 7, title: "private <b>", html_url: "https://github.com/bdelanghe/secret/pull/7" }] });
  const cookie = cookieFrom(await signInWithGithub(env, gh), SESSION_COOKIE);
  const auth = await makeAuthenticator({ rpId: HOST });
  assert.equal((await passkey(env, cookie, auth)).status, 200);
  const res = await handleMe(new Request(`${ORIGIN}/me`, { headers: { cookie: `${SESSION_COOKIE}=${cookie}` } }), env, { fetchImpl: gh.fetchImpl });
  const body = await res.text();
  assert.match(body, /bdelanghe\/secret#7/);
  assert.match(body, /private &lt;b&gt;/);
  const search = gh.calls.find((c) => c.url.includes("/search/issues"));
  assert.equal(search.init.headers.authorization, "Bearer ghu_test");
  assert.equal(search.init.cache, "no-store");
  assert.match(decodeURIComponent(search.url), /-org:empathic/);
  // The token is not in KV in the clear.
  for (const v of env.ME.map.values()) assert.doesNotMatch(String(v), /ghu_test/);
  reset();
});

test("once a passkey exists, a new GitHub session must assert it and cannot enrol another", async () => {
  const env = ENV();
  const gh = github();
  const first = cookieFrom(await signInWithGithub(env, gh), SESSION_COOKIE);
  const auth = await makeAuthenticator({ rpId: HOST });
  assert.equal((await passkey(env, first, auth)).status, 200);

  const second = cookieFrom(await signInWithGithub(env, gh), SESSION_COOKIE);
  const s = await (await handleMe(post("/me/passkey/start", second), env)).json();
  assert.equal(s.mode, "get");
  const other = await makeAuthenticator({ rpId: HOST });
  const wrong = await other.assert(s.challenge);
  const refused = await handleMe(post("/me/passkey/finish", second, { ceremonyId: s.ceremonyId, ...wrong }), env);
  assert.equal(refused.status, 403);
  assert.equal((await passkey(env, second, auth)).status, 200);
  reset();
});

test("the first passkey needs the enrol code: none, wrong, or expired is refused", async () => {
  for (const [env, code] of [
    [ENV(), undefined],
    [ENV(), ""],
    [ENV(), "claim-ticket-7Hq3"],
    [ENV({ ME_ENROL_ISSUED_AT: String(Date.now() - 60 * 60 * 1000 - 1) }), ENROL],
    [ENV({ ME_ENROL_CODE: "" }), ENROL],
  ]) {
    const cookie = cookieFrom(await signInWithGithub(env, github()), SESSION_COOKIE);
    const res = await handleMe(post("/me/passkey/start", cookie, code === undefined ? {} : { enrolCode: code }), env);
    assert.equal(res.status, 403, String(code));
    assert.equal([...env.ME.map.keys()].filter((k) => k.startsWith("me-cer:")).length, 0);
  }
  reset();
});

test("an enrol code works once: after a passkey is revoked it cannot enrol another", async () => {
  const env = ENV();
  const cookie = cookieFrom(await signInWithGithub(env, github()), SESSION_COOKIE);
  assert.equal((await passkey(env, cookie, await makeAuthenticator({ rpId: HOST }))).status, 200);
  // Take every credential away: enrolment is open again, but the code is spent.
  for (const k of [...env.ME.map.keys()]) if (!k.startsWith("me:enrol-used:")) env.ME.map.delete(k);
  const again = cookieFrom(await signInWithGithub(env, github()), SESSION_COOKIE);
  const res = await handleMe(post("/me/passkey/start", again, { enrolCode: ENROL }), env);
  assert.equal(res.status, 403);
  assert.match((await res.json()).error, /used/);
  reset();
});

test("two tabs racing one enrol code: the second finish is refused", async () => {
  const env = ENV();
  const gh = github();
  const a = cookieFrom(await signInWithGithub(env, gh), SESSION_COOKIE);
  const b = cookieFrom(await signInWithGithub(env, gh), SESSION_COOKIE);
  const sa = await (await handleMe(post("/me/passkey/start", a, { enrolCode: ENROL }), env)).json();
  const sb = await (await handleMe(post("/me/passkey/start", b, { enrolCode: ENROL }), env)).json();
  const auth = await makeAuthenticator({ rpId: HOST });
  const ok = await handleMe(post("/me/passkey/finish", a, { ceremonyId: sa.ceremonyId, ...(await auth.register(sa.challenge)) }), env);
  assert.equal(ok.status, 200);
  // Drop the credential so only the spent code stands in the way.
  for (const k of [...env.ME.map.keys()]) if (k.startsWith("me-cred:")) env.ME.map.delete(k);
  const other = await makeAuthenticator({ rpId: HOST });
  const no = await handleMe(post("/me/passkey/finish", b, { ceremonyId: sb.ceremonyId, ...(await other.register(sb.challenge)) }), env);
  assert.equal(no.status, 403);
  reset();
});

test("a passkey for another rp.id is refused", async () => {
  const env = ENV();
  const cookie = cookieFrom(await signInWithGithub(env, github()), SESSION_COOKIE);
  const auth = await makeAuthenticator({ rpId: "desk.bounded.tools" });
  assert.equal((await passkey(env, cookie, auth)).status, 403);
  reset();
});

test("passkey POSTs from another origin are refused", async () => {
  const env = ENV();
  const cookie = cookieFrom(await signInWithGithub(env, github()), SESSION_COOKIE);
  const res = await handleMe(post("/me/passkey/start", cookie, {}, "https://evil.example"), env);
  assert.equal(res.status, 403);
  reset();
});

test("an Empathic row refuses the whole private page", async () => {
  const env = ENV();
  const gh = github({ rows: [
    { repository_url: "https://api.github.com/repos/bdelanghe/a", number: 1, title: "fine", html_url: "h" },
    { repository_url: "https://api.github.com/repos/empathic/x", number: 2, title: "leak", html_url: "h" },
  ] });
  const cookie = cookieFrom(await signInWithGithub(env, gh), SESSION_COOKIE);
  await passkey(env, cookie, await makeAuthenticator({ rpId: HOST }));
  const body = await (await handleMe(new Request(`${ORIGIN}/me`, { headers: { cookie: `${SESSION_COOKIE}=${cookie}` } }), env, { fetchImpl: gh.fetchImpl })).text();
  assert.doesNotMatch(body, /leak|bdelanghe\/a#1/);
  assert.match(body, /Empathic/);
  reset();
});

test("/ and /board.json are byte-identical with and without the session cookie", async () => {
  const env = ENV();
  const cookie = cookieFrom(await signInWithGithub(env, github()), SESSION_COOKIE);
  const feed = JSON.stringify({ feed: "robertdelanghe-desk-prs", generated_at: "2026-12-13T00:00:00Z", items: [] });
  const realFetch = globalThis.fetch;
  const realNow = Date.now;
  globalThis.fetch = async () => new Response(feed, { headers: { "content-type": "application/json" } });
  Date.now = () => 1_800_000_000_000;
  try {
    for (const path of ["/", "/board.json"]) {
      const plain = await worker.fetch(new Request(`${ORIGIN}${path}`), env);
      const withCookie = await worker.fetch(new Request(`${ORIGIN}${path}`, { headers: { cookie: `${SESSION_COOKIE}=${cookie}` } }), env);
      assert.equal(plain.status, 200, path);
      assert.equal(withCookie.status, plain.status, path);
      assert.deepEqual(new Uint8Array(await withCookie.arrayBuffer()), new Uint8Array(await plain.arrayBuffer()), path);
      assert.equal(withCookie.headers.get("cache-control"), plain.headers.get("cache-control"), path);
      assert.match(plain.headers.get("cache-control"), /^public, max-age=/, path);
      assert.equal(withCookie.headers.get("set-cookie"), null, path);
    }
  } finally {
    globalThis.fetch = realFetch;
    Date.now = realNow;
    reset();
  }
});

test("read-only stays as strict: the bounded.tools login and writes are still 404", async () => {
  const env = ENV();
  configure(env);
  for (const [m, p] of [["POST", "/login/start"], ["POST", "/subscribe"], ["GET", "/queue"], ["GET", "/pending"]]) {
    const res = await worker.fetch(new Request(`${ORIGIN}${p}`, { method: m }), env);
    assert.equal(res.status, 404, `${m} ${p}`);
  }
  reset();
});
