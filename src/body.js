/**
 * A request body as text, or null once it is over `max` bytes.
 *
 * request.text() buffers whatever the client sends before any length check can
 * run, and several POST routes are anonymous, so the cost of a refusal was set
 * by the caller. A declared Content-Length over the limit is refused untouched;
 * an undeclared or understated one is read in chunks and cut off as soon as it
 * passes the limit. The limit is in bytes, not UTF-16 code units.
 */
export async function readCapped(request, max) {
  const declared = Number(request.headers.get("content-length") || 0);
  if (declared > max) return null;
  if (!request.body) return "";
  const reader = request.body.getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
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
