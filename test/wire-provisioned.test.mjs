// The transform that binds desk to its store (#39). A mis-edit here reads
// downstream as "nobody has subscribed", so it is tested against the real file.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { wire } from "../scripts/wire-provisioned.mjs";

const ARGS = { kvId: "abc123", vapidPublic: "BTestPublicKey", vapidSubject: "mailto:desk@bounded.tools" };
const strip = (s) => s.split("\n").filter((l) => !/^\s*\/\//.test(l)).join("\n");
const parse = (s) => JSON.parse(strip(s));

// A stand-in for the shape wrangler.jsonc had BEFORE provisioning. These used
// to read the real file, which was correct exactly once: the moment desk was
// provisioned (#42) the real file became wired for good, and a test requiring
// it to be unwired became permanently false. It failed the provisioning run
// itself. A fixture is the honest home for "what does wiring do"; what the real
// file deserves is a test of what it IS, which is the one below.
const UNWIRED = `{
  "name": "bounded-desk",
  "main": "src/worker.js",

  "routes": [
    { "pattern": "desk.bounded.tools", "custom_domain": true },
    { "pattern": "issues.bounded.tools", "custom_domain": true },
    { "pattern": "claims.bounded.tools", "custom_domain": true },
    { "pattern": "prs.bounded.tools", "custom_domain": true }
  ],

  "vars": {
    "FEED_URL": "https://feed.example/board.json",
    "DESK_LIMIT": "25"
  }
}`;

test("wiring adds both bindings", () => {
  const cfg = parse(wire(UNWIRED, ARGS));
  assert.deepEqual(cfg.kv_namespaces, [{ binding: "SUBSCRIPTIONS", id: "abc123" }]);
  assert.equal(cfg.vars.VAPID_PUBLIC_KEY, "BTestPublicKey");
  assert.equal(cfg.vars.VAPID_SUBJECT, "mailto:desk@bounded.tools");
});

test("nothing that was already there is lost", () => {
  const before = parse(UNWIRED);
  const after = parse(wire(UNWIRED, ARGS));
  assert.equal(after.name, before.name);
  assert.equal(after.main, before.main);
  assert.equal(after.routes.length, before.routes.length, "all four hosts survive");
  for (const k of Object.keys(before.vars)) {
    assert.equal(after.vars[k], before.vars[k], `var ${k} survives`);
  }
});

// WHAT THE REAL FILE IS, not what wiring would do to it. This is the test that
// would actually catch a bad deploy: a binding pointing at no namespace, or a
// public key that is not a P-256 point, means every push 401s at once and the
// symptom is silence.
test("the shipped wrangler.jsonc is wired, and wired correctly", () => {
  const cfg = parse(fs.readFileSync("wrangler.jsonc", "utf8"));

  const kv = (cfg.kv_namespaces || []).find((n) => n.binding === "SUBSCRIPTIONS");
  assert.ok(kv, "the SUBSCRIPTIONS binding must be present");
  assert.match(kv.id, /^[0-9a-f]{32}$/, "a real Cloudflare namespace id");

  const pub = Buffer.from(cfg.vars.VAPID_PUBLIC_KEY, "base64url");
  assert.equal(pub.length, 65, "an uncompressed P-256 point is 65 bytes");
  assert.equal(pub[0], 4, "and starts with the uncompressed tag");

  assert.match(cfg.vars.VAPID_SUBJECT, /^(mailto:|https:)/, "a contact a push service can reach");
  assert.equal(cfg.routes.length, 4, "all four hosts");
});

test("the 'not yet declared' note is removed, so no comment contradicts the config", () => {
  const source = `{
  "name": "bounded-desk",

  // ── NOT YET DECLARED: the subscription store and the VAPID keypair (#37) ──
  //
  // Both need account access this repo's CI does not have.
  //   1. wrangler kv namespace create SUBSCRIPTIONS

  "vars": {
    "DESK_LIMIT": "25"
  }
}`;
  const out = wire(source, ARGS);
  assert.ok(!out.includes("NOT YET DECLARED"), "the stale note must go");
  assert.ok(!out.includes("need account access"), "and its whole body with it");
  assert.equal(parse(out).vars.DESK_LIMIT, "25");
});

test("a config without the note is wired anyway", () => {
  const source = '{\n  "name": "x",\n\n  "vars": {\n    "A": "1"\n  }\n}';
  const cfg = parse(wire(source, ARGS));
  assert.equal(cfg.kv_namespaces[0].id, "abc123");
  assert.equal(cfg.vars.A, "1");
});

test("a config with no vars block is refused rather than silently half-written", () => {
  assert.throws(() => wire('{\n  "name": "x"\n}', ARGS), /could not find the "vars" block/);
});

test("the note is not removed when it sits BELOW the vars block", () => {
  // Range deletion is only safe forwards; a note after `vars` would otherwise
  // delete a negative span or eat real config.
  const source = '{\n  "vars": {\n    "A": "1"\n  },\n  // ── NOT YET DECLARED: something else ──\n  "z": 1\n}';
  const out = wire(source, ARGS);
  assert.ok(out.includes("NOT YET DECLARED"), "an unrelated note below stays");
  assert.equal(parse(out).z, 1);
});

test("wiring an already-wired config is refused, not applied twice", () => {
  // JSON takes the LAST duplicate key, so a second pass would parse fine and
  // leave a dead binding above the live one — correct-looking, and wrong.
  assert.throws(() => wire(wire(UNWIRED, ARGS), ARGS), /already wired/);
  // And the real file, now genuinely wired, is refused for the same reason —
  // which is the guard doing its job rather than a test artefact.
  assert.throws(() => wire(fs.readFileSync("wrangler.jsonc", "utf8"), ARGS), /already wired/);
});

test("a config that only MENTIONS the keys in prose is still wireable", () => {
  // wrangler.jsonc documents these keys in the note describing what
  // provisioning will add. A guard reading raw text sees its own documentation
  // and refuses a file that is not wired — which would have failed every real
  // run while passing every test written against a file without the note.
  const source = `{
  "name": "bounded-desk",

  // ── NOT YET DECLARED: the subscription store and the VAPID keypair (#37) ──
  //   1. wrangler kv namespace create SUBSCRIPTIONS
  //      "kv_namespaces": [{ "binding": "SUBSCRIPTIONS", "id": "<the id>" }]
  //   2. then the PUBLIC half as a var below:
  //      "VAPID_PUBLIC_KEY": "<the 65-byte point, base64url>"

  "vars": {
    "DESK_LIMIT": "25"
  }
}`;
  const cfg = parse(wire(source, ARGS));
  assert.equal(cfg.vars.VAPID_PUBLIC_KEY, "BTestPublicKey");
  assert.equal(cfg.kv_namespaces[0].id, "abc123");
});

// THE "RUN AS A SCRIPT" GUARD. `import.meta.url === file://${argv[1]}` is false
// when the path needs percent-encoding (a space) or crosses a symlink, so the
// script exited 0 having done nothing — which reads as a successful provision.
test("the script runs, and writes, from a path that needs percent-encoding", async () => {
  const os = await import("node:os");
  const path = await import("node:path");
  const { spawnSync } = await import("node:child_process");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "desk wire "));
  try {
    const script = path.join(dir, "wire-provisioned.mjs");
    fs.copyFileSync(new URL("../scripts/wire-provisioned.mjs", import.meta.url), script);
    const cfg = path.join(dir, "wrangler.jsonc");
    fs.writeFileSync(cfg, UNWIRED);
    const r = spawnSync(process.execPath, [script, cfg], {
      env: { ...process.env, KV_ID: "abc123", VAPID_PUBLIC: "BTestPublicKey", VAPID_SUBJECT: "mailto:desk@bounded.tools" },
      encoding: "utf8",
    });
    assert.equal(r.status, 0, r.stderr);
    assert.match(fs.readFileSync(cfg, "utf8"), /abc123/, "the script exited 0 without wiring anything");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("no generator script guards its main block with a raw file:// comparison", () => {
  for (const f of ["wire-provisioned", "make-tokens", "make-icons"]) {
    const src = fs.readFileSync(new URL(`../scripts/${f}.mjs`, import.meta.url), "utf8");
    assert.doesNotMatch(src, /import\.meta\.url\s*===\s*`file:\/\/\$\{process\.argv\[1\]\}`/, f);
  }
});
