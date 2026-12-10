// The CSP report sink (#79, second half): each host's policy names it, it
// accepts both report formats, and it logs a reduced summary, never the body.
import { test } from "node:test";
import assert from "node:assert/strict";
import worker from "../src/worker.js";
import { handleCspReport, reportsFrom, MAX_REPORT_BYTES } from "../src/csp-report.js";

const HOSTS = ["desk.bounded.tools", "issues.bounded.tools", "claims.bounded.tools", "prs.bounded.tools"];

const post = (host, body, type) =>
  worker.fetch(
    new Request(`https://${host}/csp-report`, {
      method: "POST",
      headers: { "content-type": type },
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
    {},
  );

/** Capture console.log while `fn` runs. */
async function logged(fn) {
  const lines = [];
  const real = console.log;
  console.log = (s) => lines.push(s);
  try {
    return { result: await fn(), lines };
  } finally {
    console.log = real;
  }
}

const CF_INLINE = {
  "document-uri": "https://desk.bounded.tools/?secret=1#frag",
  "violated-directive": "script-src-elem",
  "effective-directive": "script-src-elem",
  "blocked-uri": "inline",
  "script-sample": "(function(){window.__CF$cv$params={r:'a354d092d926c339'}})()",
  disposition: "enforce",
};

const now = new Date().toISOString();
const FEEDS = {
  "https://feed.example/board.json": { feed: "front-desk-public", generated_at: now, items: [] },
  "https://feed.example/prs.json": { feed: "front-desk-prs-public", generated_at: now, items: [] },
  "https://feed.example/ci.json": {
    feed: "repo-standard-conformance", generated_at: now,
    totals: { rows: 0, caller: { present: 0, absent: 0, unreadable: 0 },
      standard_run: { green: 0, red: 0, other: 0, none: 0, unreadable: 0 },
      test_lane: { present: 0, absent: 0, "n/a": 0, unmeasured: 0 }, findings: 0, gaps: 0 },
    standard: { selftest: { state: "green" } }, repos: [],
  },
};
const ENV = {
  FEED_URL: "https://feed.example/board.json",
  PRS_FEED_URL: "https://feed.example/prs.json",
  CI_FEED_URL: "https://feed.example/ci.json",
  DESK_LIMIT: "25",
};

test("every host's page reports to its own /csp-report, and the group is defined (#79)", async () => {
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => new Response(JSON.stringify(FEEDS[url]), { status: 200 });
  try {
    for (const host of HOSTS) {
      const res = await worker.fetch(new Request(`https://${host}/`), ENV);
      assert.equal(res.status, 200, host);
      const csp = res.headers.get("content-security-policy");
      assert.ok(csp, `${host} sends a policy`);
      assert.match(csp, /; report-uri \/csp-report; report-to csp$/, host);
      assert.equal(res.headers.get("reporting-endpoints"), 'csp="/csp-report"', host);
    }
  } finally {
    globalThis.fetch = real;
  }
  const offline = await worker.fetch(new Request("https://desk.bounded.tools/offline"), ENV);
  assert.match(offline.headers.get("content-security-policy"), /report-to csp/);
  assert.equal(offline.headers.get("reporting-endpoints"), 'csp="/csp-report"');
  const health = await worker.fetch(new Request("https://desk.bounded.tools/healthz"), ENV);
  assert.equal(health.headers.get("reporting-endpoints"), null, "no policy, no endpoint header");
});

test("a report-uri report on any host is logged as a summary and answered 204 (#79)", async () => {
  for (const host of HOSTS) {
    const { result, lines } = await logged(() => post(host, { "csp-report": CF_INLINE }, "application/csp-report"));
    assert.equal(result.status, 204, host);
    assert.equal(result.headers.get("strict-transport-security"), "max-age=31536000");
    assert.equal(lines.length, 1, host);
    assert.deepEqual(JSON.parse(lines[0]), {
      event: "csp-violation", host, directive: "script-src-elem", blocked: "inline", page: "/", disposition: "enforce",
    });
  }
});

test("the summary never carries the script sample, the query or the fragment (#79)", async () => {
  const { lines } = await logged(() => post("desk.bounded.tools", { "csp-report": CF_INLINE }, "application/csp-report"));
  assert.ok(!lines[0].includes("a354d092"), "no script sample");
  assert.ok(!lines[0].includes("secret"), "no query");
  assert.ok(!lines[0].includes("frag"), "no fragment");
});

test("a Reporting API batch is read, csp-violation entries only, blocked URLs cut to their origin (#79)", async () => {
  const batch = [
    { type: "csp-violation", url: "https://prs.bounded.tools/", body: {
      documentURL: "https://prs.bounded.tools/x?y=1", effectiveDirective: "img-src",
      blockedURL: "https://tracker.example/pixel.gif?id=42", disposition: "enforce" } },
    { type: "deprecation", body: { id: "x" } },
  ];
  const { result, lines } = await logged(() => post("prs.bounded.tools", batch, "application/reports+json"));
  assert.equal(result.status, 204);
  assert.equal(lines.length, 1);
  assert.deepEqual(JSON.parse(lines[0]), {
    event: "csp-violation", host: "prs.bounded.tools", directive: "img-src",
    blocked: "https://tracker.example", page: "/x", disposition: "enforce",
  });
});

test("the sink refuses what is not a report, and logs nothing for it (#79)", async () => {
  const cases = [
    [post("desk.bounded.tools", "hello", "text/plain"), 415],
    [post("desk.bounded.tools", "{not json", "application/csp-report"), 400],
    [post("desk.bounded.tools", "x".repeat(MAX_REPORT_BYTES + 1), "application/csp-report"), 413],
  ];
  for (const [p, status] of cases) {
    const { result, lines } = await logged(() => p);
    assert.equal(result.status, status);
    assert.equal(lines.length, 0);
  }
});

test("a body past the cap is refused even without a content-length (#79)", async () => {
  const big = new TextEncoder().encode("x".repeat(MAX_REPORT_BYTES + 10));
  const stream = new ReadableStream({
    start(c) {
      for (let i = 0; i < big.length; i += 1024) c.enqueue(big.slice(i, i + 1024));
      c.close();
    },
  });
  const req = new Request("https://desk.bounded.tools/csp-report", {
    method: "POST", headers: { "content-type": "application/csp-report" }, body: stream, duplex: "half",
  });
  const res = await handleCspReport(req, "desk.bounded.tools", () => assert.fail("must not log"));
  assert.equal(res.status, 413);
});

test("odd field values are dropped rather than logged (#79)", () => {
  const out = reportsFrom({ "csp-report": {
    "effective-directive": "script-src; injected", "blocked-uri": "inline", "document-uri": "https://d/" } });
  assert.deepEqual(out, [], "a directive that is not a bare name drops the report");
  const [r] = reportsFrom({ "csp-report": {
    "effective-directive": "img-src", "blocked-uri": "javascript:alert(1)", "document-uri": 7 } });
  assert.equal(r.blocked, "javascript");
  assert.equal(r.page, null);
  assert.equal(reportsFrom(new Array(50).fill({ type: "csp-violation", body: { effectiveDirective: "img-src" } })).length, 3,
    "a batch is capped");
  const [deep] = reportsFrom({ "csp-report": {
    "effective-directive": "img-src", "document-uri": "https://desk.bounded.tools/human/q_secret123" } });
  assert.equal(deep.page, "/human/…", "only the first path segment, never a question id");
  const [odd] = reportsFrom({ "csp-report": {
    "effective-directive": "img-src", "document-uri": `https://d/${"%41".repeat(60)}` } });
  assert.equal(odd.page, null, "a segment that is not a plain name is dropped");
});

test("identical reports in one batch are logged once (#79)", async () => {
  const one = { type: "csp-violation", body: { effectiveDirective: "img-src", blockedURL: "inline", documentURL: "https://d/" } };
  const { lines } = await logged(() => post("desk.bounded.tools", [one, one, one], "application/reports+json"));
  assert.equal(lines.length, 1);
});

test("a declared content-length past the cap is refused before the body is read (#79)", async () => {
  const req = new Request("https://desk.bounded.tools/csp-report", {
    method: "POST",
    headers: { "content-type": "application/csp-report", "content-length": String(MAX_REPORT_BYTES + 1) },
    body: "{}",
  });
  const res = await handleCspReport(req, "desk.bounded.tools", () => assert.fail("must not log"));
  assert.equal(res.status, 413);
});

test("GET /csp-report is the ordinary 404 on every host, never the board (#78, #79)", async () => {
  for (const host of HOSTS) {
    const res = await worker.fetch(new Request(`https://${host}/csp-report`), ENV);
    assert.equal(res.status, 404, host);
  }
});

test("only POST reaches the sink: other writes still meet the method gate (#79)", async () => {
  const res = await worker.fetch(new Request("https://desk.bounded.tools/csp-report", { method: "PUT" }), {});
  assert.equal(res.status, 405);
});
