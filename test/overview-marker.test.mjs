// The overview's rank slot (desk#61): each section's slot means what the same
// slot means on that section's own page, or it is absent.
import { test } from "node:test";
import assert from "node:assert/strict";
import { renderOverview } from "../src/render.js";

const AT = Date.parse("2026-08-25T15:00:00Z");

const section = (key, host, note) => ({
  key, host, ok: true, count: 1, shown: 1, generated_at: "2026-08-25T12:00:00Z",
  items: [{ repo: "bounded-systems/prx", number: 434, title: `${key} row`, url: `https://e/${key}`, note }],
});

const page = () => renderOverview({
  ok: true, generated_at: "2026-08-25T12:00:00Z", head: 5,
  sections: [
    section("issues", "issues.bounded.tools", "17.30"),
    // A claims feed that DID carry a status must still not fill the slot: the
    // claims page omits it (#10), so the overview must too.
    section("claims", "claims.bounded.tools", "In progress"),
    // What selectOverview actually puts here: `#N`, which only repeats the
    // where-line — the reason renderPrs dropped it.
    section("prs", "prs.bounded.tools", "#434"),
    section("ci", "github.com/bounded-systems/.github", "3"),
  ],
}, AT, 60);

// The markup between one section's opening tag and the next, so an assertion
// about one section cannot be satisfied by another.
const sectionHtml = (html, key) => {
  const start = html.indexOf(`<section class="sec" id="${key}"`);
  assert.notEqual(start, -1, `no ${key} section`);
  const next = html.indexOf("<section", start + 1);
  return html.slice(start, next === -1 ? undefined : next);
};

test("ISSUES KEEP THEIR BOARD SCORE IN THE OVERVIEW'S SLOT", () => {
  const s = sectionHtml(page(), "issues");
  assert.match(s, /<p class="row__score">[^\n]*Board score[^\n]*17\.30<\/p>/);
});

test("REPO HEALTH KEEPS ITS FINDINGS COUNT IN THE OVERVIEW'S SLOT", () => {
  const s = sectionHtml(page(), "ci");
  assert.match(s, /<p class="row__score">[^\n]*Findings[^\n]*3<\/p>/);
});

test("CLAIMS ROWS ON THE OVERVIEW HAVE NO MARKER, EVEN WITH A STATUS IN THE FEED", () => {
  const s = sectionHtml(page(), "claims");
  assert.match(s, /claims row/);
  assert.doesNotMatch(s, /class="row__score"/);
  assert.doesNotMatch(s, /In progress/);
  assert.doesNotMatch(s, /Status/);
});

test("PR ROWS ON THE OVERVIEW HAVE NO #N MARKER REPEATING THE WHERE-LINE", () => {
  const s = sectionHtml(page(), "prs");
  assert.match(s, /prs row/);
  assert.doesNotMatch(s, /class="row__score"/);
  assert.doesNotMatch(s, /Pull request <\/span>/);
});
