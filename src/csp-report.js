// CSP violation reports (#79, second half).
//
// The policy said what it forbids but could not say what it saw: with no
// report sink, a violation in a visitor's browser was invisible from here. The
// known one is Cloudflare's challenge-platform script, injected inline into
// every response and blocked by `script-src 'self'` on every page load. This
// sink is what tells that expected violation apart from a new one.
//
// WHERE REPORTS GO, and why only there. A report is an anonymous POST that any
// client can send with any body, the same class of input #75 warned about. So
// this sink stores nothing in KV, fetches nothing, and forwards nothing to a
// third party. It writes ONE summary line to the Worker's own log (Workers
// Logs, enabled by `observability` in wrangler.jsonc) and answers 204. The line
// is a few fields reduced to fixed shapes, never the raw body: no script
// sample, no query strings, no full URLs, no client address.
//
// Both report formats are accepted, because browsers differ:
//   - `report-uri` sends `application/csp-report`: { "csp-report": { ... } }
//   - `report-to` (Reporting API) sends `application/reports+json`:
//     [ { "type": "csp-violation", "body": { ... } }, ... ]

/** The path both directives point at, on every host. */
export const CSP_REPORT_PATH = "/csp-report";

/** The Reporting API group name `report-to` names. */
export const CSP_REPORT_GROUP = "csp";

/** Appended to every CSP this Worker sends. Relative, so each host reports to itself. */
export const CSP_REPORT_DIRECTIVES = `report-uri ${CSP_REPORT_PATH}; report-to ${CSP_REPORT_GROUP}`;

/** The Reporting-Endpoints header that defines the group. */
export const REPORTING_ENDPOINTS = `${CSP_REPORT_GROUP}="${CSP_REPORT_PATH}"`;

/** A report body is small; anything past this is not one. */
export const MAX_REPORT_BYTES = 16 * 1024;

/**
 * At most this many reports are read from one Reporting API batch, and
 * identical summaries in it are logged once. A batch is anonymous input, so
 * one request must not buy many log lines.
 */
const MAX_BATCH = 3;

const KEYWORDS = new Set(["inline", "eval", "wasm-eval", "data", "blob", "self", "trusted-types-policy", "trusted-types-sink"]);

/** A directive name, or null: lower-case letters and hyphens only. */
function directive(v) {
  return typeof v === "string" && /^[a-z-]{1,40}$/.test(v) ? v : null;
}

/** The blocked resource reduced to a keyword or a bare origin. Never a path or query. */
function blocked(v) {
  if (typeof v !== "string" || v === "") return null;
  if (KEYWORDS.has(v)) return v;
  try {
    const u = new URL(v);
    if (u.protocol === "http:" || u.protocol === "https:" || u.protocol === "wss:" || u.protocol === "ws:") {
      return u.origin.slice(0, 120);
    }
    return u.protocol.replace(/[^a-z-]/g, "").slice(0, 20) || null;
  } catch {
    return null;
  }
}

/**
 * The page's FIRST path segment only: "/", "/pending", or "/human/…". Never a
 * query, a fragment, or a deeper segment, so a question's id in /human/<id>
 * is not logged, and a caller cannot put a long string of its choosing here.
 */
function page(v) {
  if (typeof v !== "string") return null;
  try {
    const [, first = "", ...rest] = new URL(v).pathname.split("/");
    if (!/^[A-Za-z0-9._-]{0,40}$/.test(first)) return null;
    return `/${first}${rest.length ? "/…" : ""}`;
  } catch {
    return null;
  }
}

/** One report body, in either format's field names, reduced to the summary fields. */
export function summarize(body) {
  if (!body || typeof body !== "object") return null;
  const eff = directive(body.effectiveDirective ?? body["effective-directive"] ?? body["violated-directive"]);
  if (!eff) return null;
  const disposition = body.disposition === "report" ? "report" : "enforce";
  return {
    directive: eff,
    blocked: blocked(body.blockedURL ?? body["blocked-uri"]),
    page: page(body.documentURL ?? body["document-uri"]),
    disposition,
  };
}

/** Every summarizable report in a parsed request body, in either format. */
export function reportsFrom(parsed) {
  if (Array.isArray(parsed)) {
    return parsed
      .slice(0, MAX_BATCH)
      .filter((r) => r && r.type === "csp-violation")
      .map((r) => summarize(r.body))
      .filter(Boolean);
  }
  if (parsed && typeof parsed === "object" && parsed["csp-report"]) {
    const one = summarize(parsed["csp-report"]);
    return one ? [one] : [];
  }
  return [];
}

/**
 * The body as text, or null once it passes `max` bytes. Read in chunks and
 * stopped there, so a chunked body with no content-length is never buffered
 * whole.
 */
async function boundedText(request, max) {
  if (!request.body) return "";
  const reader = request.body.getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done: end, value } = await reader.read();
    if (end) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  const all = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    all.set(c, at);
    at += c.byteLength;
  }
  return new TextDecoder().decode(all);
}

const done = (status) => new Response(null, { status, headers: { "cache-control": "no-store" } });

/**
 * POST /csp-report. Answers 204 for anything it could read, 413 for an
 * oversized body, 415 for a type that is not a report, and 400 for a body that
 * is not JSON. The status only matters to the browser, which ignores it; it is
 * there for anyone testing the door by hand.
 */
export async function handleCspReport(request, host, log = console.log) {
  const type = (request.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
  if (type !== "application/csp-report" && type !== "application/reports+json" && type !== "application/json") {
    return done(415);
  }
  const declared = Number(request.headers.get("content-length") || 0);
  if (declared > MAX_REPORT_BYTES) return done(413);
  const text = await boundedText(request, MAX_REPORT_BYTES);
  if (text === null) return done(413);
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return done(400);
  }
  const lines = new Set(
    reportsFrom(parsed).map((r) => JSON.stringify({ event: "csp-violation", host: String(host).slice(0, 60), ...r })),
  );
  for (const line of lines) log(line);
  return done(204);
}
