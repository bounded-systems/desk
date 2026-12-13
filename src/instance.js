// Which desk this Worker is: the org it reads, the feeds it trusts, the hosts it answers on.
//
// desk is a module with instances, not a fork per owner. bounded.tools is the first
// instance and every default below is exactly what it ran before this file existed, so a
// Worker deployed with no instance vars renders byte-for-byte what it always did. A second
// instance (a person's public repos, say) sets the vars in its own wrangler config, kept in
// its own repo, and deploys this module at a pinned commit under its OWN Worker name.
//
// ONE VALUE PER DEPLOYMENT. A Worker's env is fixed for the life of the deployment, so the
// router calls configure(env) at the top of every request and everything else reads
// instance(). Tests that never call configure() see the bounded.tools defaults.
//
// A HOST SET TO "" IS NOT SERVED. An instance that answers on one host (its front door)
// sets ISSUES_HOST, CLAIMS_HOST and PRS_HOST to "": the overview then links nowhere for
// those sections instead of pointing a reader at another instance's pages.
//
// DESK_READ_ONLY="1" turns off every surface that writes or needs a desk login: /subscribe,
// /approval, /notify, /human, /login, /pending, /queue and notify.js. Those belong to
// bounded.tools (their passkey rp.id and keeper are bounded.tools names) and an instance
// on another domain cannot honour them.

export const DEFAULTS = Object.freeze({
  name: "Front Desk",
  owner: "Bounded Systems",
  hosts: Object.freeze({
    desk: "desk.bounded.tools",
    issues: "issues.bounded.tools",
    claims: "claims.bounded.tools",
    prs: "prs.bounded.tools",
  }),
  // The owner prefix the rows' repo names are shortened by.
  repoPrefix: "bounded-systems/",
  // The `feed` names the selectors require. A desk that reads another instance's feed
  // fails closed, which is the point of naming them.
  feeds: Object.freeze({ board: "front-desk-public", prs: "front-desk-prs-public" }),
  ciSectionHost: "github.com/bounded-systems/.github",
  securityContact: "https://github.com/bounded-systems/desk/security/advisories/new",
  securityPolicy: "https://github.com/bounded-systems/.github/blob/main/SECURITY.md",
  readOnly: false,
  repoHealth: true,
  board: true,
  private: false,
});

let current = DEFAULTS;

/** The instance this Worker is serving. */
export function instance() {
  return current;
}

const pick = (env, key, fallback) => (env && typeof env[key] === "string" ? env[key] : fallback);
// For a host, "" is meaningful (not served); for everything else an empty value means default.
const host = (env, key, fallback) => {
  const v = pick(env, key, fallback).trim().toLowerCase();
  return v === "" ? null : v;
};
const text = (env, key, fallback) => {
  const v = pick(env, key, "").trim();
  return v === "" ? fallback : v;
};

/** Derive an instance from a Worker env. Pure: does not change instance(). */
export function fromEnv(env) {
  return Object.freeze({
    name: text(env, "DESK_NAME", DEFAULTS.name),
    owner: text(env, "DESK_OWNER", DEFAULTS.owner),
    hosts: Object.freeze({
      desk: host(env, "DESK_HOST", DEFAULTS.hosts.desk),
      issues: host(env, "ISSUES_HOST", DEFAULTS.hosts.issues),
      claims: host(env, "CLAIMS_HOST", DEFAULTS.hosts.claims),
      prs: host(env, "PRS_HOST", DEFAULTS.hosts.prs),
    }),
    repoPrefix: text(env, "DESK_REPO_PREFIX", DEFAULTS.repoPrefix),
    feeds: Object.freeze({
      board: text(env, "FEED_NAME", DEFAULTS.feeds.board),
      prs: text(env, "PRS_FEED_NAME", DEFAULTS.feeds.prs),
    }),
    ciSectionHost: text(env, "CI_SECTION_HOST", DEFAULTS.ciSectionHost),
    securityContact: text(env, "SECURITY_CONTACT", DEFAULTS.securityContact),
    securityPolicy: text(env, "SECURITY_POLICY", DEFAULTS.securityPolicy),
    readOnly: text(env, "DESK_READ_ONLY", "") === "1",
    // DESK_REPO_HEALTH="0": no Repo health section; CI_FEED_URL is then not read.
    repoHealth: text(env, "DESK_REPO_HEALTH", "") !== "0",
    // DESK_BOARD="0": no project board, so no issue queue or claims section;
    // FEED_URL is then not read. For an owner whose board the feed cannot read.
    board: text(env, "DESK_BOARD", "") !== "0",
    // DESK_PRIVATE="1": the pages show rows not everyone may see (a tailnet desk),
    // so no shared cache may keep them: every page and JSON is private, no-store.
    private: text(env, "DESK_PRIVATE", "") === "1",
  });
}

/** Set the instance from this request's env, and return it. */
export function configure(env) {
  current = fromEnv(env);
  return current;
}

/** Back to the bounded.tools defaults (tests). */
export function reset() {
  current = DEFAULTS;
}
