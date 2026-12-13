# @bounded-systems/desk

The Front Desk, live. A standalone Cloudflare Worker that renders the org's
board **at request time**, across four hosts.

## One question per host

| host | answers | selector |
| --- | --- | --- |
| [`issues.bounded.tools`](https://issues.bounded.tools) | what is worth picking up, ranked by the board | `select` |
| [`claims.bounded.tools`](https://claims.bounded.tools) | what is already spoken for | `selectClaims` |
| [`prs.bounded.tools`](https://prs.bounded.tools) | what is open and awaiting a check | `selectPrs` |
| [`desk.bounded.tools`](https://desk.bounded.tools) | all three at a glance — the front door | `selectOverview` |

The front door also carries a fourth section, **Repo health** (#81): which public repos run
the org's standard CI and whether it passes, read from the snapshot `bounded-systems/.github`
publishes daily (`selectCi`). It has no host of its own yet, so it links to the snapshot.

One Worker, selected by hostname, because the selection rules **are** the
product: four Workers would be four deploys, four broker entries, and four
chances for "claimable" to come to mean four different things.

The split is #7. `desk` used to *be* the issue queue, with claim facts mixed in —
an "already claimed" tile and a held-back line. A queue of what to pick up and a
register of what is taken are different questions, and the page trying to answer
both answered neither cleanly. So the queue moved to `issues`, claims got
`claims`, and `desk` took the job its name implies. The claimed count did not
vanish; it moved to the host that owns it, and the queue carries a pointer —
exactly the move #480/#713 made when PRs left the desk.

**`claims` says *that* a row is claimed, never *by whom*.** The public filter
deliberately drops `assignees` — it publishes the board's ranking, not a roster
of who is working on what — so the page says so rather than letting a reader
assume the names were cut for space. The claimant is named in the claim comment
on the issue itself.

## Why this is an app and not a page

`bounded.tools/desk` was a static page: `gen-desk.mjs` spliced a generated
region into `desk.html` from a committed `data/front-desk.json`. That design has
one unavoidable property — a static build can only ever state the age it had
when it was built. The site's generator was careful about this and refused to
print "3 hours ago", because the phrase would be a lie the moment the page was
cached. It could only print the stamp.

The deeper mismatch was cadence. The projection lane publishes **hourly**; the
site deploys behind `npm run check` (30-plus gates), a hermetic nix build,
Sigstore keyless signing, a GHCR OCI artifact, cosign verification and an
approval gate. That pipeline is right for a site whose claims are load-bearing
and wrong for a ranking that changes every hour — so in practice the data was
re-piped by hand, and on 2026-08-25 the live page was serving a 5-day-old
snapshot behind its own "this snapshot is old" banner while the lane was running
perfectly well.

Reading the feed per request makes the staleness banner mean what it says: it
now fires when the **lane** stops, not when a deploy hasn't happened.

## What it does not do

**It does not rank.** `Score` comes from the board and is carried through
untouched; the app only sorts on it and truncates. A ranking computed here would
be a different board wearing the same name. `select()` in `src/select.js` is a faithful port
of the site's `trim-front-desk.mjs`, which holds the same line as
`front-desk.sh` — the three readers must agree about what "claimable" means, or
a session and the page it reads are looking at different boards.

Claimable is: `Status == "Todo"`, not claimed, `type == "Issue"`, and carrying a
numeric `Score`. Everything excluded is counted and printed, so the list is
never silently capped.

## Fail-closed

Every failure — feed unreachable, non-200, a snapshot with no parseable
`generated_at`, or a feed that does not identify itself as the one that host
renders — renders "the board could not be read" with a 5xx. Never an empty list:
*"nothing claimable"* and *"the board could not be read"* are different
sentences, and only one of them is ever true.

The overview is the one page that can be **partly** unreadable, and it fails
closed per section: the sections that answered are rendered in full, the one that
did not keeps its slot and says why in its own words, and the page is still
served with a 5xx. Dropping the section, or printing `0`, are the two ways to
turn "nobody could tell" into "there is nothing" — which is the same mistake at
section scale.

That last guard matters most. The **private** projection carries private repos'
issue titles. `front-desk-public.sh` produces the publishable copy under a
default-deny visibility filter, and this Worker re-checks the feed's own name
before rendering a single row, so a mistyped `FEED_URL` cannot put a private
title on a public page.

## Configuration

Vars live in `wrangler.jsonc`; the secrets do not. A deployment missing a
secret or the store answers 503 on the writes that need it rather than falling
back to something weaker.

| setting | kind | meaning |
| --- | --- | --- |
| `FEED_URL` | var | The **filtered** `front-desk-public` feed, published by [`front-desk-feed`](https://github.com/bounded-systems/front-desk-feed). Serves both the issue queue and the claims page — a claim is a fact the board already carries about a row, so splitting the hosts splits the question, not the source of truth. |
| `PRS_FEED_URL` | var | The `front-desk-prs-public` feed, published by the same run. |
| `CI_FEED_URL` | var | The `repo-standard-conformance` snapshot that `bounded-systems/.github` publishes daily. Rendered only as the overview's Repo health section. Not read when `DESK_REPO_HEALTH` is `0`. |
| `DESK_LIMIT` | var | Rows the issue queue renders (default 25). |
| `DESK_HOST`, `ISSUES_HOST`, `CLAIMS_HOST`, `PRS_HOST` | var | Override a hostname, for a preview, a rename or another instance. Set to `""` and the host is not served: the other pages stop linking to it. |
| `DESK_NAME`, `DESK_OWNER` | var | The page and app names (default `Front Desk`, `Bounded Systems`). |
| `DESK_REPO_PREFIX` | var | The owner prefix row names are shortened by (default `bounded-systems/`). |
| `FEED_NAME`, `PRS_FEED_NAME` | var | The `feed` names the pages require (default `front-desk-public`, `front-desk-prs-public`). Another instance names its own, so a wrong URL fails closed. |
| `CI_SECTION_HOST` | var | The label of the Repo health section (default `github.com/bounded-systems/.github`). |
| `SECURITY_CONTACT`, `SECURITY_POLICY` | var | The `Contact:` and `Policy:` lines of `/.well-known/security.txt`. |
| `DESK_BOARD` | var | `0` leaves out the overview's issue queue and claims sections, for an owner with no readable board; `FEED_URL` is then not read. |
| `DESK_PRIVATE` | var | `1` marks every page and JSON `private, no-store`, for an instance whose rows not everyone may see. |
| `DESK_LOGIN` | var | `github-app` turns on `/me` (src/me.js): the owner's private view on a public instance, behind GitHub App user sign-in (numeric user id and an installation on that account) plus a passkey. Only for a host in `RP_IDS`/`OWNERS`; anywhere else `/me` is a 404. `DESK_READ_ONLY` is unchanged by it. |
| `ME` | Durable Object binding (class `MeStore`, SQLite; a KV namespace also works) | `/me`'s sessions, OAuth states, passkey ceremonies and the enrolled passkey. Needed with `DESK_LOGIN`. |
| `ME_SESSION_SECRET` | secret | Signs the `/me` session cookie and encrypts the stored GitHub user token. Needed with `DESK_LOGIN`. |
| `GITHUB_APP_CLIENT_ID` | secret | The desk GitHub App's client id, written by its manifest ceremony. Needed with `DESK_LOGIN`. |
| `GITHUB_APP_CLIENT_SECRET` | secret | That App's client secret, written by the same ceremony, machine-side. Needed with `DESK_LOGIN`. |
| `ME_ENROL_CODE` | secret | One-time enrol code, made by the same ceremony and shown to the App's creator as a claim ticket. The first passkey needs it on top of the GitHub sign-in; it works once. Without it, enrolment is closed. |
| `ME_ENROL_ISSUED_AT` | secret | When that code was made, in epoch milliseconds. The code expires one hour later. |
| `DESK_REPO_HEALTH` | var | `0` leaves out the overview's Repo health section; `CI_FEED_URL` is then not read. |
| `DESK_READ_ONLY` | var | `1` turns off every write and every login-gated read (`/subscribe`, `/approval`, `/notify`, `/human`, `/login`, `/pending`, `/queue`, `/notify.js`). Those are bounded.tools surfaces: their passkey `rp.id` and keeper are bounded.tools names. |

### Instances

desk is a module with instances (`src/instance.js`). bounded.tools is the first, and every default above is what it has always run, so `wrangler.jsonc` here sets none of them. Another instance keeps its own wrangler config in its own repo: a **different Worker `name`** (the same name would replace this Worker), its own routes, its own feeds, `DESK_READ_ONLY = "1"`, and `main` pointing at this repo's `src/worker.js` at a pinned commit.
| `VAPID_PUBLIC_KEY` | var | The public half of the Web Push signing key. Handed to the browser by `/notify.js`; without it `/subscribe` answers 503. |
| `VAPID_SUBJECT` | var | The `mailto:` or `https:` contact a push service can reach. |
| `VAPID_PRIVATE_KEY` | secret | The private half. Generated and stored by `deploy.yml`, never printed and never in this repo. |
| `SESSION_SECRET` | secret | Signs desk login's session cookies. Set out of band; without it a login cannot finish (503). |
| `SUBSCRIPTIONS` | KV binding | The one store: push subscriptions, pending approvals, questions and their answers, and desk login's credentials and challenges. |

The feed is cosign-signed, and this Worker does **not** verify that signature: a
keyless verification per request is not something an edge render can afford. It
gets TLS plus the pinned repo, and the signature stays available for anything
verifying out of band — CI, or a job that verifies once and republishes. That is
a real gap, named rather than papered over.

This is also **not the whole board**. The public feed carries public rows by
construction, so the page says it is showing the public feed rather than
implying it shows everything.

### Off Cloudflare

`scripts/serve-local.mjs` serves the same Worker with `node:http`, for an instance on one
machine behind its own gate (a tailnet desk behind tailnet identity). It reads the vars above
from its environment, listens on `DESK_LISTEN` (default `127.0.0.1:8790`), and accepts
`file:` feed URLs, read from disk on each request. Nothing selects or renders outside
`src/worker.js`, so "claimable" means the same on every instance. Such an instance usually
sets `DESK_PRIVATE=1` and `DESK_READ_ONLY=1`.

An instance with no project board (`DESK_BOARD=0`) gets its PR feed from
`scripts/search-prs.mjs`: GitHub search queries (`DESK_PRS_QUERIES`, one per line) written as
the instance's own `PRS_FEED_NAME`, atomically, to `DESK_PRS_OUT`. `DESK_GITHUB_API` points it
at a caching proxy; `DESK_PRS_PUBLIC_ONLY=1` adds `is:public` to every query and refuses to
write if any row says its repository is private. The script's header lists every variable.

## Paths

Every host serves these four; the first three over its own selection.

| path | |
| --- | --- |
| `/` | the page, as HTML |
| `/board.json` | the same selection, as JSON |
| `/healthz` | liveness that does **not** touch the feed, so "is the Worker up" and "is the board readable" stay separately answerable |
| `/.well-known/security.txt` | an RFC 9116 security contact, naming this host's https URL as canonical |

Any hostname that is not one of the three named ones — a `workers.dev` preview
above all — gets the overview. It is the safe default: it links to everything, so
a reader who landed on an unnamed host is never stuck on a page that looks like
the whole answer.

Everything below is served on the overview host (`desk.bounded.tools`) **only**.
On `issues`, `claims` and `prs` each of these paths is a 404.

Three different doors guard the writes, and none opens another:

- **OIDC** — a GitHub Actions token from a workflow pinned in `src/oidc.js`
  (`NOTIFY_WORKFLOW_REFS`), at `refs/heads/main`. It authenticates a workflow,
  not a person.
- **desk login** — a passkey for `desk.bounded.tools`, held as a session cookie.
  It gates viewing and answering. Approving stays at the keeper, under the
  keyholder passkey.
- **none** — anonymous, by design, and listed as such.

| path | method | door | |
| --- | --- | --- | --- |
| `/notify` | POST | OIDC | fan a "the board changed" push out to every subscription |
| `/approval` | POST | OIDC | record a pending keeper approval, then push; the url must be a `keeper.bounded.tools/a/<id>` address |
| `/human` | POST | OIDC | ask a person a question; answers with its id and the address it is answered at |
| `/human`, `/human.json` | GET | desk login | every question on file, as a page or as JSON |
| `/human/<id>`, `/human/<id>.json` | GET | none | one question at its own unguessable address |
| `/human/<id>/answer` | POST | desk login | record a person's answer, once |
| `/queue`, `/queue.json` | GET | desk login | the pending approvals, each a link to the keeper |
| `/pending` | GET | none | the one thing a push should say right now; the service worker reads it because a push carries no payload |
| `/subscribe` | POST | none | store this device's push subscription |
| `/login/register/start`, `/login/register/finish` | POST | none | register a passkey; the result is a pending credential that can do nothing |
| `/login/activate` | POST | a keeper grant | redeem a keeper grant; pending becomes live |
| `/login/start`, `/login/finish` | POST | none | the login ceremony; sets the session cookie |
| `/login/revoke` | POST | desk login | revoke a credential |
| `/login/logout` | POST | none | clear the session cookie |
| `/manifest.webmanifest`, `/sw.js`, `/notify.js`, `/offline` | GET | none | the installable app: manifest, service worker, opt-in script, offline page |
| `/icon.svg`, `/icon-<size>.png`, `/apple-touch-icon.png`, `/apple-touch-icon-precomposed.png` | GET | none | icons; sizes 200, 460 and 1024 |

`test/readme.test.mjs` fails when the Worker routes a path or reads a setting
that is not named in these two sections.

## Prerequisites, as they stand

All four that were open when this app replaced the static page are closed:
the feed lane runs, the broker carries this repo's deploy entries, all four
custom domains are attached (`deploy.yml` probes each for a 200 after every
deploy), and `bounded-systems/site` retired its `desk.html` generator in
[site#242](https://github.com/bounded-systems/site/pull/242), merged
2026-08-26.

## Develop

```sh
npm test          # node --test, no network
npx wrangler dev  # needs FEED_URL
```
