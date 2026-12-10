// The subscription store (#37).
//
// A subscription is not a secret, but the SET of them is the only thing here
// worth protecting: it is a list of devices belonging to real people. The VAPID
// keypair, by contrast, authenticates us to a push service and encrypts
// nothing — someone holding it can only push to endpoints they already have.
// So this file, not push.js, is where the care goes.

/** Longest endpoint we will store. Real ones are ~200 chars; this is slack, not a target. */
const MAX_ENDPOINT = 1024;

/**
 * The push services browsers hand out endpoints on, and nothing else (#75).
 *
 * The https check in `validateSubscription` was written to stop a subscribe
 * call pointing this Worker's sender at an arbitrary host, and it checked only
 * the scheme: it refused http://attacker and admitted https://attacker. An
 * anonymous POST then chose a host the fan-out would fetch, carrying a VAPID JWT
 * signed for that host's own origin. The real set is small and stable, so it is
 * listed rather than inferred:
 *
 *   fcm.googleapis.com            Chrome and other Chromium browsers
 *   *.push.services.mozilla.com   Firefox
 *   *.notify.windows.com          Edge on Windows (WNS)
 *   *.push.apple.com              Safari, and Home Screen apps on iOS
 *
 * A browser that moves to a push service not listed here is refused until the
 * list names it. That is the safe direction, and the refusal says why.
 */
const PUSH_HOSTS = ["fcm.googleapis.com"];
const PUSH_HOST_SUFFIXES = [".push.services.mozilla.com", ".notify.windows.com", ".push.apple.com"];

/**
 * Whether `endpoint` is an https URL on a listed push service, on the default
 * port and with no userinfo. The fan-out asks this too (notify.js), so a record
 * stored before the list existed is never fetched either.
 */
export function isPushServiceEndpoint(endpoint) {
  let url;
  try {
    url = new URL(endpoint);
  } catch {
    return false;
  }
  if (url.protocol !== "https:" || url.port !== "" || url.username !== "" || url.password !== "") return false;
  // `hostname` is already lowercased and punycoded by the URL parser, so this
  // compares the host the fetch will resolve, not the text the caller sent.
  const host = url.hostname;
  return PUSH_HOSTS.includes(host) || PUSH_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix));
}

/**
 * KV key for a subscription. Keyed by a hash of the endpoint rather than the
 * endpoint itself so that re-subscribing the same device OVERWRITES rather than
 * accumulating — a browser hands back the same endpoint, and a store keyed by
 * anything else would grow a duplicate on every visit.
 *
 * Hashed rather than raw because the raw endpoint contains a per-device
 * identifier and KV keys turn up in logs and dashboards that the values do not.
 */
export async function subscriptionKey(endpoint, subtle = crypto.subtle) {
  const digest = await subtle.digest("SHA-256", new TextEncoder().encode(endpoint));
  return "sub:" + [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Accept only what we can actually push to.
 *
 * The keys are validated even though a payload-less push never uses them:
 * storing a subscription without them means the day we add encryption, every
 * subscription taken before that day is quietly unusable, and the only symptom
 * is some devices not being notified.
 */
export function validateSubscription(input) {
  if (!input || typeof input !== "object") return { ok: false, error: "not an object" };
  const { endpoint, keys } = input;
  if (typeof endpoint !== "string" || endpoint.length === 0) return { ok: false, error: "missing endpoint" };
  if (endpoint.length > MAX_ENDPOINT) return { ok: false, error: "endpoint too long" };
  let url;
  try {
    url = new URL(endpoint);
  } catch {
    return { ok: false, error: "endpoint is not a URL" };
  }
  // https only. A push service is always https, and accepting anything else
  // would let a subscribe call point this Worker's sender at an arbitrary host.
  if (url.protocol !== "https:") return { ok: false, error: "endpoint must be https" };
  // And on a push service (#75). The comment above names the right risk; the
  // scheme alone does not stop it.
  if (!isPushServiceEndpoint(endpoint)) {
    return {
      ok: false,
      error: "endpoint must be on a known push service (FCM, Mozilla, WNS or Apple), on the default port, with no userinfo",
    };
  }
  if (!keys || typeof keys !== "object") return { ok: false, error: "missing keys" };
  if (typeof keys.p256dh !== "string" || typeof keys.auth !== "string") {
    return { ok: false, error: "missing keys.p256dh or keys.auth" };
  }
  return { ok: true, value: { endpoint, keys: { p256dh: keys.p256dh, auth: keys.auth } } };
}

/**
 * How long a stored subscription lives without being renewed (#75, proposal 2).
 *
 * WITHOUT ONE THE STORE ONLY GROWS. The one delete is the fan-out's, on a push
 * service's 404 or 410, so an endpoint that never answers either (a dead device
 * a service has stopped tracking, a record stored before the host list existed)
 * was permanent, and every later fan-out paid for it.
 *
 * WHY THIS DOES NOT DROP A DEVICE THAT IS IN USE. Two writes renew it. The page
 * re-POSTs its subscription on every load once permission is granted
 * (`subscribeAndStore` in worker.js), and the fan-out rewrites every record a
 * push service accepted a push for (notify.js). So a device is renewed each time
 * the board is opened and each time a push reaches it, and a device that does
 * age out comes back by itself the next time the board is opened.
 *
 * WHY 90 DAYS. What it ages out is a record no push service accepted and none
 * declared gone, for a quarter, with the board never opened on that device. A
 * quarter is long enough that this is a device nobody is using, and short
 * enough that a dead record is gone within a season rather than never.
 */
export const SUBSCRIPTION_TTL_SECONDS = 90 * 24 * 60 * 60;

/**
 * Store one subscription. Idempotent: same device, same key, one record.
 * Storing it again renews its TTL, which is what keeps a device in use alive.
 */
export async function putSubscription(kv, subscription, now = Date.now) {
  const key = await subscriptionKey(subscription.endpoint);
  await kv.put(key, JSON.stringify({ ...subscription, created_at: new Date(now()).toISOString() }), {
    expirationTtl: SUBSCRIPTION_TTL_SECONDS,
  });
  return key;
}

/** Every stored subscription. Paginates, because KV list() is capped per call. */
export async function listSubscriptions(kv) {
  const out = [];
  let cursor;
  do {
    const page = await kv.list({ prefix: "sub:", cursor });
    for (const { name } of page.keys) {
      const raw = await kv.get(name);
      if (!raw) continue;
      try {
        out.push({ key: name, ...JSON.parse(raw) });
      } catch {
        // A record we cannot parse is a record we can never push to or prune by
        // endpoint, so it is dropped here rather than left to fail every send.
        await kv.delete(name);
      }
    }
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  return out;
}

/**
 * Give a TTL to every record stored before records had one (#75's TTL, #119).
 *
 * putSubscription has set a TTL since #119, but a record written before it has
 * none, and the fan-out renews only what a push service accepted. So the very
 * records the TTL exists for (refused by the push-service list, or answered
 * "failed" or "retry" for ever) were the ones that never got one. This stamps
 * each such record once, body unchanged, after which KV lists it with an
 * `expiration` and it is never touched here again. Returns how many it stamped.
 */
export async function stampUntimed(kv) {
  let stamped = 0;
  let cursor;
  do {
    const page = await kv.list({ prefix: "sub:", cursor });
    for (const { name, expiration } of page.keys) {
      if (expiration) continue;
      // Per key: a write KV refuses (e.g. a concurrent /subscribe or fan-out
      // inside its one-write-a-second limit) skips this key until the next
      // fan-out, and does not hold up every key after it.
      try {
        const raw = await kv.get(name);
        if (!raw) continue;
        await kv.put(name, raw, { expirationTtl: SUBSCRIPTION_TTL_SECONDS });
        stamped++;
      } catch {
        /* retried on the next fan-out */
      }
    }
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  return stamped;
}

export async function deleteSubscription(kv, key) {
  await kv.delete(key);
}
