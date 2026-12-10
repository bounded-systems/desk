// Does the desk Worker need SESSION_SECRET minted? (#113)
//
// Desk login signs its session cookies with the Worker secret SESSION_SECRET,
// and a deployment without it closes every gated route with a 503 (#100). It
// was meant to be set out of band, and never was. The deploy lane already
// mints VAPID_PRIVATE_KEY inside the run, where no human sees it; this lets it
// do the same for SESSION_SECRET.
//
// MINT ONLY INTO AN ANSWER THAT SAYS IT IS ABSENT. Rotating the secret signs
// every person out (wrangler.jsonc), so a secret list this cannot read is
// "unknown", never "absent": the lane skips the mint and deploys as before.
//
// Input: what `wrangler secret list --format json` prints.

/** "present", "absent" or "unknown". */
export function decide(listText) {
  // Wrangler may print its banner before the JSON: the list starts at the
  // first line that opens an array.
  const lines = listText.split("\n");
  const start = lines.findIndex((l) => l.trimStart().startsWith("["));
  if (start < 0) return "unknown";
  let list;
  try {
    list = JSON.parse(lines.slice(start).join("\n"));
  } catch {
    return "unknown";
  }
  if (!Array.isArray(list) || !list.every((s) => s && typeof s.name === "string")) return "unknown";
  return list.some((s) => s.name === "SESSION_SECRET") ? "present" : "absent";
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const fs = await import("node:fs");
  process.stdout.write(decide(fs.readFileSync(0, "utf8")) + "\n");
}
