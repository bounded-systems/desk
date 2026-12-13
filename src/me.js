// /me — ONE PERSON'S PRIVATE VIEW on a public desk instance.
//
// A public instance (desk.robertdelanghe.dev) shows a person's public PRs to
// everyone. /me shows the same person, and nobody else, the rows the public page
// must not carry: their open PRs in private repositories. It is a separate
// path on purpose. `/` and `/board.json` never read the cookie this sets, so
// they stay one shared, edge-cacheable response, and that is tested byte for byte.
//
// ── WHO MAY SIGN IN: TWO FACTORS, BOTH CHECKED ON EVERY SIGN-IN ─────────────
//
//   1. GitHub, through a GitHub App's USER authorization (not an OAuth App).
//      The code is exchanged server-side. Then, with the user token:
//        GET /user                must be the instance owner's NUMERIC id (OWNERS,
//                                 a literal; logins can be renamed, ids cannot).
//        GET /user/installations  must hold an installation on that same account.
//      That endpoint lists only installations of the App that issued the token,
//      so a token from another App cannot pass. The App is private (`public: false`
//      in its manifest), so it cannot be installed on any other account.
//   2. A passkey, rp.id = the instance's own host. The FIRST passkey is enrolled
//      only inside a session that has just passed (1) AND with the one-time enrol
//      code (ME_ENROL_CODE) that bdelanghe/infra's create-app run printed for the
//      App's creator: valid one hour from ME_ENROL_ISSUED_AT, used once. A GitHub
//      sign-in alone never enrols. That replaces the keeper grant login.js waits on. Once one exists, sign-in asks for an assertion and
//      never enrols again from the web. A lost passkey is removed machine-side.
//
// Nothing App-specific is a literal: the client id and secret are Worker
// secrets the manifest ceremony writes. So this file and the instance's config
// can be fixed by commit SHA before the App exists.
//
// ── RP_ID: A LITERAL MAP, NEVER THE Host HEADER ─────────────────────────────
//
// login.js's argument still holds. A relying party taken from the request
// would let any host this Worker answers on, previews included, nominate itself.
// So the rp.id comes from instance().hosts.desk, and only if that host is in
// RP_IDS. The request's hostname must also equal it exactly, or /me is a 404.
//
// ── WHAT IS PRIVATE, AND HOW IT STAYS THAT WAY ──────────────────────────────
//
// - Every /me response is `Cache-Control: private, no-store` with `Vary: cookie`.
// - The private rows are fetched PER REQUEST with the visitor's own token
//   (`cache: "no-store"`). They never go through readFeed, never into a feed,
//   and never into anything `/` or `/board.json` renders.
// - Nothing Empathic: the query carries -org:empathic, and any row that still
//   names an empathic repo refuses the whole page rather than being filtered.
// - The user token is stored server-side in KV, AES-GCM-encrypted under a key
//   derived from ME_SESSION_SECRET. A KV read alone does not yield it, and its
//   record expires with the token (8 h at most).
import { b64url, verifyAssertion, verifyRegistration } from "./webauthn.js";
import { listKeys } from "./kv.js";
import { instance } from "./instance.js";
import { meStore } from "./me-store.js";

/** Instance host → rp.id. Literal, for the reason in the header. */
export const RP_IDS = Object.freeze({
  "desk.robertdelanghe.dev": "desk.robertdelanghe.dev",
});

/** Instance host → the one GitHub account that may sign in there. The id decides. */
export const OWNERS = Object.freeze({
  "desk.robertdelanghe.dev": Object.freeze({ login: "bdelanghe", id: 1240090 }),
});

/** The switch. Separate from DESK_READ_ONLY, which stays exactly as strict. */
export const LOGIN_MODE = "github-app";

export const GITHUB_WEB = "https://github.com";
export const GITHUB_API = "https://api.github.com";

export const SESSION_COOKIE = "__Host-desk_me";
export const STATE_COOKIE = "__Host-desk_me_state";
/** Lax, not Strict: the GitHub callback is a cross-site top-level navigation. */
const COOKIE_ATTRS = "Path=/; Secure; HttpOnly; SameSite=Lax";

export const STATE_TTL_SECONDS = 600;
export const CEREMONY_TTL_SECONDS = 120;
/** A GitHub App user token lives 8 h; a session never outlives it. */
export const SESSION_TTL_SECONDS = 8 * 60 * 60;

export const PRIVATE_QUERY = (login) => `is:pr is:open author:${login} archived:false -org:empathic`;

const STATE_PREFIX = "me-state:";
const SESS_PREFIX = "me-sess:";
const CER_PREFIX = "me-cer:";
const CRED_PREFIX = "me-cred:";

const RE_B64URL = /^[A-Za-z0-9_-]{1,512}$/;
const randomB64 = (n) => b64url.encode(crypto.getRandomValues(new Uint8Array(n)));
const te = new TextEncoder();
const td = new TextDecoder();

// ── responses ────────────────────────────────────────────────────────────────

const CSP_ME =
  "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; img-src 'self' data:; " +
  "connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";

const PRIVATE_HEADERS = {
  "cache-control": "private, no-store",
  "vary": "cookie",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
};

const notFound = () =>
  new Response("not found\n", { status: 404, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } });

const page = (body, status = 200, extra = {}) =>
  new Response(body, {
    status,
    headers: { ...PRIVATE_HEADERS, "content-type": "text/html; charset=utf-8", "content-security-policy": CSP_ME, ...extra },
  });

const jsonOut = (body, status = 200, extra = {}) =>
  new Response(JSON.stringify(body) + "\n", {
    status,
    headers: { ...PRIVATE_HEADERS, "content-type": "application/json; charset=utf-8", ...extra },
  });

const redirect = (location, cookies = []) => {
  const h = new Headers({ ...PRIVATE_HEADERS, location });
  for (const c of cookies) h.append("set-cookie", c);
  return new Response(null, { status: 303, headers: h });
};

const esc = (s) =>
  String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

// ── config ───────────────────────────────────────────────────────────────────

/**
 * This instance's /me, or null (then every /me path is a 404). Needs the switch,
 * a host in both literal maps, and a request on exactly that host.
 */
export function meConfig(env, hostname) {
  if (!env || env.DESK_LOGIN !== LOGIN_MODE) return null;
  const host = instance().hosts.desk;
  if (!host || hostname !== host) return null;
  const rpId = RP_IDS[host];
  const owner = OWNERS[host];
  if (!rpId || !owner) return null;
  return { host, rpId, origin: `https://${rpId}`, owner };
}

/** The deploy-time parts. Missing any: 503, never a degraded sign-in. */
function deployed(env) {
  const missing = ["ME", "ME_SESSION_SECRET", "GITHUB_APP_CLIENT_ID", "GITHUB_APP_CLIENT_SECRET"].filter((k) => !env[k]);
  return missing.length ? missing : null;
}

// ── cookies and the session ──────────────────────────────────────────────────

function cookieValue(request, name) {
  const header = request.headers.get("cookie");
  if (!header) return null;
  for (const part of header.split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return null;
}

async function hmac(secret, text) {
  const key = await crypto.subtle.importKey("raw", te.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return b64url.encode(new Uint8Array(await crypto.subtle.sign("HMAC", key, te.encode(text))));
}

/** `sid.mac`. The MAC is checked before KV is read: a forged cookie costs no read. */
async function signedId(secret, id) {
  return `${id}.${await hmac(secret, `me:${id}`)}`;
}

async function readSignedId(secret, raw) {
  if (typeof raw !== "string") return null;
  const [id, mac, extra] = raw.split(".");
  if (extra !== undefined || !RE_B64URL.test(id || "") || !RE_B64URL.test(mac || "")) return null;
  const want = await hmac(secret, `me:${id}`);
  // Constant-time enough for equal-length base64url: compare every byte.
  if (want.length !== mac.length) return null;
  let diff = 0;
  for (let i = 0; i < want.length; i++) diff |= want.charCodeAt(i) ^ mac.charCodeAt(i);
  return diff === 0 ? id : null;
}

async function tokenKey(secret) {
  const base = await crypto.subtle.importKey("raw", te.encode(secret), "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: te.encode("desk-me-token-v1"), info: new Uint8Array() },
    base,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

async function seal(secret, text, sid) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: te.encode(sid) }, await tokenKey(secret), te.encode(text));
  return `${b64url.encode(iv)}.${b64url.encode(new Uint8Array(ct))}`;
}

async function unseal(secret, sealed, sid) {
  const [iv, ct] = String(sealed).split(".");
  const pt = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: b64url.decode(iv), additionalData: te.encode(sid) },
    await tokenKey(secret),
    b64url.decode(ct),
  );
  return td.decode(pt);
}

const sessionCookie = (v, ttl) => `${SESSION_COOKIE}=${v}; ${COOKIE_ATTRS}; Max-Age=${ttl}`;
const clearedSession = () => `${SESSION_COOKIE}=; ${COOKIE_ATTRS}; Max-Age=0`;
const stateCookie = (v) => `${STATE_COOKIE}=${v}; ${COOKIE_ATTRS}; Max-Age=${STATE_TTL_SECONDS}`;
const clearedState = () => `${STATE_COOKIE}=; ${COOKIE_ATTRS}; Max-Age=0`;

/** The session record behind this request's cookie, re-read on every request, or null. */
export async function currentSession(request, env, now = Date.now()) {
  const sid = await readSignedId(env.ME_SESSION_SECRET, cookieValue(request, SESSION_COOKIE));
  if (!sid) return null;
  const raw = await env.ME.get(SESS_PREFIX + sid);
  if (!raw) return null;
  let rec;
  try {
    rec = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!rec || rec.sid !== sid || typeof rec.exp !== "number" || now >= rec.exp) return null;
  return rec;
}

async function putSession(env, rec, now) {
  const ttl = Math.max(60, Math.floor((rec.exp - now) / 1000));
  await env.ME.put(SESS_PREFIX + rec.sid, JSON.stringify(rec), { expirationTtl: ttl });
}

// ── passkeys ─────────────────────────────────────────────────────────────────

const credKey = (rpId, id) => `${CRED_PREFIX}${rpId}:${id}`;

export async function credentials(kv, rpId) {
  const out = [];
  for await (const k of listKeys(kv, `${CRED_PREFIX}${rpId}:`)) {
    const raw = await kv.get(k.name);
    if (!raw) continue;
    try {
      const rec = JSON.parse(raw);
      if (rec && rec.rpId === rpId && rec.status === "live") out.push(rec);
    } catch {
      // an unreadable record admits nobody
    }
  }
  return out;
}

const bytes = (v) => {
  if (typeof v !== "string" || !RE_B64URL.test(v)) return null;
  try {
    return b64url.decode(v);
  } catch {
    return null;
  }
};

function sameOrigin(request, cfg) {
  return request.headers.get("origin") === cfg.origin;
}

/** The first passkey's one-time enrol code: one hour from issue, used once. */
export const ENROL_TTL_MS = 60 * 60 * 1000;
const ENROL_USED_PREFIX = "me:enrol-used:";

async function sha256Hex(text) {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", te.encode(String(text))));
  return Array.from(d, (x) => x.toString(16).padStart(2, "0")).join("");
}

/** The enrol code's hash if `given` is the live, unused code; otherwise why not. */
async function enrolCheck(env, given, now) {
  if (!env.ME_ENROL_CODE) return { why: "no enrol code is configured; enrolment is closed" };
  const issued = Number(env.ME_ENROL_ISSUED_AT);
  if (!Number.isFinite(issued) || now < issued || now >= issued + ENROL_TTL_MS) return { why: "the enrol code has expired" };
  if (typeof given !== "string" || given.length === 0) return { why: "the first passkey needs the enrol code" };
  const [want, got] = await Promise.all([sha256Hex(env.ME_ENROL_CODE), sha256Hex(given)]);
  if (want !== got) return { why: "wrong enrol code" };
  if (await env.ME.get(ENROL_USED_PREFIX + want)) return { why: "that enrol code has been used" };
  return { hash: want };
}

async function passkeyStart(request, env, cfg, now) {
  if (!sameOrigin(request, cfg)) return jsonOut({ error: "cross-origin" }, 403);
  const sess = await currentSession(request, env, now);
  if (!sess) return jsonOut({ error: "sign in with GitHub first" }, 401);
  let body = {};
  try {
    body = (await request.json()) || {};
  } catch {
    body = {};
  }
  const live = await credentials(env.ME, cfg.rpId);
  const mode = live.length === 0 ? "create" : "get";
  let enrolHash = null;
  if (mode === "create") {
    const ok = await enrolCheck(env, body.enrolCode, now);
    if (!ok.hash) return jsonOut({ error: ok.why }, 403);
    enrolHash = ok.hash;
  }
  const ceremonyId = randomB64(16);
  const challenge = randomB64(32);
  await env.ME.put(
    CER_PREFIX + ceremonyId,
    JSON.stringify({ mode, challenge, sid: sess.sid, enrolHash, exp: now + CEREMONY_TTL_SECONDS * 1000 }),
    { expirationTtl: CEREMONY_TTL_SECONDS },
  );
  const value = { mode, ceremonyId, challenge, rpId: cfg.rpId, userVerification: "required" };
  if (mode === "create") {
    value.user = { id: b64url.encode(te.encode(String(cfg.owner.id))), name: cfg.owner.login, displayName: cfg.owner.login };
  } else {
    value.allowCredentials = live.map((c) => ({ type: "public-key", id: c.credentialId }));
  }
  return jsonOut(value);
}

async function passkeyFinish(request, env, cfg, now) {
  if (!sameOrigin(request, cfg)) return jsonOut({ error: "cross-origin" }, 403);
  const sess = await currentSession(request, env, now);
  if (!sess) return jsonOut({ error: "sign in with GitHub first" }, 401);
  let body;
  try {
    body = await request.json();
  } catch {
    return jsonOut({ error: "body must be JSON" }, 400);
  }
  if (!body || !RE_B64URL.test(String(body.ceremonyId || ""))) return jsonOut({ error: "no ceremony" }, 400);
  // Single use: taken before anything is verified.
  const key = CER_PREFIX + body.ceremonyId;
  const raw = await env.ME.get(key);
  await env.ME.delete(key);
  const cer = raw ? JSON.parse(raw) : null;
  if (!cer || cer.sid !== sess.sid || now >= cer.exp) return jsonOut({ error: "that ceremony is not open" }, 403);
  const challenge = b64url.decode(cer.challenge);

  let credentialId;
  if (cer.mode === "create") {
    // Enrolment is gated twice: this session passed GitHub, and no passkey exists
    // yet. Re-checked here, since another tab may have enrolled in between.
    if ((await credentials(env.ME, cfg.rpId)).length !== 0) return jsonOut({ error: "a passkey is already enrolled" }, 409);
    // The enrol code was checked at start; it may have been spent since by another tab.
    if (!cer.enrolHash || (await env.ME.get(ENROL_USED_PREFIX + cer.enrolHash))) {
      return jsonOut({ error: "that enrol code has been used" }, 403);
    }
    const attestationObject = bytes(body.attestationObject);
    const clientDataJSON = bytes(body.clientDataJSON);
    if (!attestationObject || !clientDataJSON) return jsonOut({ error: "attestationObject and clientDataJSON must be base64url" }, 400);
    let reg;
    try {
      reg = await verifyRegistration({ attestationObject, clientDataJSON, challenge, origin: cfg.origin, rpId: cfg.rpId });
    } catch (e) {
      return jsonOut({ error: `registration refused: ${e.message}` }, 403);
    }
    credentialId = reg.credentialId;
    await env.ME.put(
      credKey(cfg.rpId, credentialId),
      JSON.stringify({
        rpId: cfg.rpId,
        credentialId,
        publicKey: reg.publicKey,
        signCount: reg.signCount,
        status: "live",
        ownerId: cfg.owner.id,
        enrolledAt: now,
        enrolledBy: { githubUserId: sess.userId, installationId: sess.installationId },
      }),
    );
    await env.ME.put(ENROL_USED_PREFIX + cer.enrolHash, String(now));
  } else {
    const authenticatorData = bytes(body.authenticatorData);
    const clientDataJSON = bytes(body.clientDataJSON);
    const signature = bytes(body.signature);
    if (!authenticatorData || !clientDataJSON || !signature) return jsonOut({ error: "assertion fields must be base64url" }, 400);
    if (!RE_B64URL.test(String(body.credentialId || ""))) return jsonOut({ error: "no credential id" }, 400);
    const rawCred = await env.ME.get(credKey(cfg.rpId, body.credentialId));
    const credential = rawCred ? JSON.parse(rawCred) : null;
    if (!credential || credential.status !== "live" || credential.rpId !== cfg.rpId) {
      return jsonOut({ error: "no live passkey at that id" }, 403);
    }
    try {
      await verifyAssertion({ credential, authenticatorData, clientDataJSON, signature, challenge, origin: cfg.origin, rpId: cfg.rpId });
    } catch (e) {
      return jsonOut({ error: `assertion refused: ${e.message}` }, 403);
    }
    credentialId = credential.credentialId;
  }
  await putSession(env, { ...sess, stage: "full", credentialId }, now);
  return jsonOut({ ok: true });
}

// ── GitHub ───────────────────────────────────────────────────────────────────

async function githubStart(env, cfg) {
  const state = randomB64(32);
  await env.ME.put(STATE_PREFIX + state, "1", { expirationTtl: STATE_TTL_SECONDS });
  const u = new URL(`${GITHUB_WEB}/login/oauth/authorize`);
  u.searchParams.set("client_id", env.GITHUB_APP_CLIENT_ID);
  u.searchParams.set("redirect_uri", `${cfg.origin}/me/github/callback`);
  u.searchParams.set("state", state);
  u.searchParams.set("allow_signup", "false");
  return redirect(u.toString(), [stateCookie(state)]);
}

const ghHeaders = (token) => ({
  accept: "application/vnd.github+json",
  authorization: `Bearer ${token}`,
  "user-agent": "bounded-systems-desk-me",
  "x-github-api-version": "2022-11-28",
});

async function githubCallback(request, url, env, cfg, now, fetchImpl) {
  const refusal = (why, status = 403) => page(signedOutPage(cfg, why), status, { "set-cookie": clearedState() });
  const state = url.searchParams.get("state") || "";
  const code = url.searchParams.get("code") || "";
  // The state is bound to this browser (cookie) AND single-use (KV).
  if (!RE_B64URL.test(state) || cookieValue(request, STATE_COOKIE) !== state) return refusal("that sign-in did not start here");
  if (!(await env.ME.get(STATE_PREFIX + state))) return refusal("that sign-in has expired; start again");
  await env.ME.delete(STATE_PREFIX + state);
  if (!code || code.length > 200) return refusal("GitHub returned no code", 400);

  const tokRes = await fetchImpl(`${GITHUB_WEB}/login/oauth/access_token`, {
    method: "POST",
    headers: { accept: "application/json", "content-type": "application/json", "user-agent": "bounded-systems-desk-me" },
    body: JSON.stringify({
      client_id: env.GITHUB_APP_CLIENT_ID,
      client_secret: env.GITHUB_APP_CLIENT_SECRET,
      code,
      redirect_uri: `${cfg.origin}/me/github/callback`,
    }),
    cache: "no-store",
  });
  const tok = tokRes.ok ? await tokRes.json().catch(() => null) : null;
  if (!tok || typeof tok.access_token !== "string" || !tok.access_token) return refusal("GitHub did not issue a token", 502);
  const token = tok.access_token;

  const userRes = await fetchImpl(`${GITHUB_API}/user`, { headers: ghHeaders(token), cache: "no-store" });
  const user = userRes.ok ? await userRes.json().catch(() => null) : null;
  if (!user || user.id !== cfg.owner.id) return refusal("this desk's private view is for its owner only");

  const instRes = await fetchImpl(`${GITHUB_API}/user/installations?per_page=100`, { headers: ghHeaders(token), cache: "no-store" });
  const inst = instRes.ok ? await instRes.json().catch(() => null) : null;
  const installation = inst && Array.isArray(inst.installations)
    ? inst.installations.find((i) => i && i.account && i.account.id === cfg.owner.id && i.target_type === "User")
    : null;
  if (!installation) return refusal("the desk App is not installed on the owner's account");

  const expiresIn = Number(tok.expires_in) > 0 ? Math.min(Number(tok.expires_in), SESSION_TTL_SECONDS) : SESSION_TTL_SECONDS;
  const sid = randomB64(16);
  const rec = {
    sid,
    stage: "github",
    userId: user.id,
    installationId: installation.id,
    token: await seal(env.ME_SESSION_SECRET, token, sid),
    exp: now + expiresIn * 1000,
  };
  await putSession(env, rec, now);
  return redirect("/me", [sessionCookie(await signedId(env.ME_SESSION_SECRET, sid), expiresIn), clearedState()]);
}

/** The private rows, fetched now, with this visitor's own token. Never cached. */
export async function privateRows(token, login, fetchImpl = fetch) {
  const u = new URL(`${GITHUB_API}/search/issues`);
  u.searchParams.set("q", PRIVATE_QUERY(login));
  u.searchParams.set("per_page", "50");
  u.searchParams.set("sort", "updated");
  const res = await fetchImpl(u.toString(), { headers: ghHeaders(token), cache: "no-store" });
  if (!res.ok) return { ok: false, reason: `GitHub search answered ${res.status}` };
  const body = await res.json().catch(() => null);
  if (!body || !Array.isArray(body.items)) return { ok: false, reason: "GitHub search answered something unreadable" };
  const rows = body.items.map((it) => ({
    repo: String(it.repository_url || "").replace(`${GITHUB_API}/repos/`, ""),
    number: it.number,
    title: String(it.title || ""),
    url: String(it.html_url || ""),
    updated: String(it.updated_at || ""),
  }));
  const emp = rows.filter((r) => r.repo.toLowerCase().startsWith("empathic/"));
  if (emp.length) return { ok: false, reason: "a row named an Empathic repository; nothing Empathic is shown here, so nothing is" };
  return { ok: true, rows };
}

// ── pages ────────────────────────────────────────────────────────────────────

const shell = (title, inner) => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow"><title>${esc(title)}</title>
<style>:root{color-scheme:light dark}body{font:16px/1.5 system-ui,sans-serif;max-width:44rem;margin:2rem auto;padding:0 1rem}
a{color:LinkText}button{font:inherit;padding:.4rem .9rem}li{margin:.35rem 0}.why{opacity:.8}</style></head>
<body><main>${inner}</main></body></html>
`;

function signedOutPage(cfg, why = "") {
  return shell(`${instance().name}: private view`, `<h1>Private view</h1>
<p>This page is for ${esc(cfg.owner.login)} only. Sign in with GitHub, then your passkey.</p>
${why ? `<p class="why" role="alert">${esc(why)}</p>` : ""}
<p><a href="/me/github">Sign in with GitHub</a></p>`);
}

function passkeyPage(cfg) {
  return shell(`${instance().name}: private view`, `<h1>Private view</h1>
<p>GitHub says you are ${esc(cfg.owner.login)}. Finish with your passkey.</p>
<p><label>Enrol code, only for your first passkey <input id="enrol" autocomplete="one-time-code" spellcheck="false"></label></p>
<p><button id="passkey" type="button">Use passkey</button></p>
<p class="why" id="status" role="status"></p>
<script src="/me.js"></script>`);
}

function rowsPage(cfg, result) {
  const body = result.ok
    ? result.rows.length
      ? `<ul>${result.rows
          .map((r) => `<li><a href="${esc(r.url)}">${esc(r.repo)}#${esc(r.number)}</a> ${esc(r.title)}</li>`)
          .join("")}</ul>`
      : "<p>No open PRs.</p>"
    : `<p class="why" role="alert">${esc(result.reason)}</p>`;
  return shell(`${instance().name}: private view`, `<h1>Your open PRs, in repositories the desk App is installed on</h1>
<p class="why">Fetched just now with your own GitHub token, for you only. Nothing here is cached or published.</p>
${body}
<form method="post" action="/me/logout"><button type="submit">Sign out</button></form>`);
}

/** The passkey ceremony, served from this origin so `script-src 'self'` allows it. */
export const ME_JS = `(() => {
  const b = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4)), (c) => c.charCodeAt(0));
  const s = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\\+/g, "-").replace(/\\//g, "_").replace(/=+$/, "");
  const say = (t) => { document.getElementById("status").textContent = t; };
  const post = async (path, body) => {
    const r = await fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body || {}), credentials: "same-origin" });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || r.status);
    return j;
  };
  document.getElementById("passkey").addEventListener("click", async () => {
    try {
      const o = await post("/me/passkey/start", { enrolCode: document.getElementById("enrol").value.trim() });
      let out;
      if (o.mode === "create") {
        const c = await navigator.credentials.create({ publicKey: {
          challenge: b(o.challenge), rp: { id: o.rpId, name: o.rpId },
          user: { id: b(o.user.id), name: o.user.name, displayName: o.user.displayName },
          pubKeyCredParams: [{ type: "public-key", alg: -7 }, { type: "public-key", alg: -257 }],
          authenticatorSelection: { residentKey: "preferred", userVerification: "required" }, timeout: 120000 } });
        out = { ceremonyId: o.ceremonyId, attestationObject: s(c.response.attestationObject), clientDataJSON: s(c.response.clientDataJSON) };
      } else {
        const c = await navigator.credentials.get({ publicKey: {
          challenge: b(o.challenge), rpId: o.rpId, userVerification: "required", timeout: 120000,
          allowCredentials: o.allowCredentials.map((x) => ({ type: "public-key", id: b(x.id) })) } });
        out = { ceremonyId: o.ceremonyId, credentialId: s(c.rawId), authenticatorData: s(c.response.authenticatorData),
          clientDataJSON: s(c.response.clientDataJSON), signature: s(c.response.signature) };
      }
      await post("/me/passkey/finish", out);
      location.reload();
    } catch (e) { say("Passkey refused: " + e.message); }
  });
})();
`;

// ── the router for /me ───────────────────────────────────────────────────────

/** Is this path one of /me's? The Worker routes it here before anything else. */
export const isMePath = (path) => path === "/me" || path === "/me.js" || path.startsWith("/me/");

export async function handleMe(request, rawEnv, { now = Date.now(), fetchImpl = fetch } = {}) {
  const url = new URL(request.url);
  const cfg = meConfig(rawEnv, url.hostname);
  if (!cfg) return notFound();
  const missing = deployed(rawEnv);
  if (missing) return jsonOut({ error: `the private view is not configured: ${missing.join(", ")}` }, 503);
  // ME is a Durable Object namespace in production (see me-store.js); KV-shaped either way.
  const env = { ...rawEnv, ME: meStore(rawEnv.ME) };
  const { pathname: path } = url;
  const m = request.method;

  if (m === "GET" && path === "/me.js") {
    return new Response(ME_JS, {
      status: 200,
      headers: { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" },
    });
  }
  if (m === "GET" && path === "/me/github") return githubStart(env, cfg);
  if (m === "GET" && path === "/me/github/callback") return githubCallback(request, url, env, cfg, now, fetchImpl);
  if (m === "POST" && path === "/me/passkey/start") return passkeyStart(request, env, cfg, now);
  if (m === "POST" && path === "/me/passkey/finish") return passkeyFinish(request, env, cfg, now);
  if (m === "POST" && path === "/me/logout") {
    if (!sameOrigin(request, cfg)) return jsonOut({ error: "cross-origin" }, 403);
    const sess = await currentSession(request, env, now);
    if (sess) await env.ME.delete(SESS_PREFIX + sess.sid);
    return redirect("/me", [clearedSession()]);
  }
  if ((m === "GET" || m === "HEAD") && path === "/me") {
    const sess = await currentSession(request, env, now);
    if (!sess) return page(signedOutPage(cfg));
    if (sess.stage !== "full") return page(passkeyPage(cfg));
    let token;
    try {
      token = await unseal(env.ME_SESSION_SECRET, sess.token, sess.sid);
    } catch {
      return page(signedOutPage(cfg, "that session could not be read; sign in again"), 401, { "set-cookie": clearedSession() });
    }
    return page(rowsPage(cfg, await privateRows(token, cfg.owner.login, fetchImpl)));
  }
  return notFound();
}
