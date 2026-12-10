/**
 * Every key under `prefix`, one KV list() page at a time.
 *
 * KV caps a list() call at 1000 keys, so a caller that reads one page sees only
 * the first thousand. This yields what list() returns for each key
 * ({ name, expiration, metadata }) across every page. A caller that stops early
 * stops the paging too: the next page is only fetched once this one is used up.
 */
export async function* listKeys(kv, prefix) {
  let cursor;
  do {
    const page = await kv.list({ prefix, cursor });
    yield* page.keys;
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
}
