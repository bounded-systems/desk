// What a drift test does when @bounded-systems/brand is not installed.
//
// It is a devDependency, so on a machine with no install there is nothing to
// compare against and a skip is honest. In CI it is not: a skipped drift check
// is a brand bump that lands unexamined. The PR test command sets
// BRAND_REQUIRED=1 after installing, which turns the skip into a failure.
import assert from "node:assert/strict";

export function withoutBrand(t, env = process.env) {
  const why = "@bounded-systems/brand is not installed";
  if (env.BRAND_REQUIRED) assert.fail(`BRAND_REQUIRED is set and ${why} — run \`npm ci\``);
  return t.skip(why);
}
