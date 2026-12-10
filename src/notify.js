// The fan-out: everything stored, one push each, prune what is gone (#37).
//
// This is where the two halves meet, and it is deliberately the only place that
// deletes. push.js decides what a status MEANS; subscriptions.js knows how to
// remove one; neither can prune on its own, so there is exactly one line in the
// codebase that can empty the store and it is guarded by `outcome === "gone"`.

import { authorizationsByAudience, audienceFor, sendPush } from "./push.js";
import { deleteSubscription, isPushServiceEndpoint, listSubscriptions, putSubscription, stampUntimed } from "./subscriptions.js";

/**
 * Notify every subscribed device.
 *
 * Returns a census rather than a boolean, because "sent 0 of 0" and "sent 0 of
 * 12" are different facts and a caller that cannot tell them apart will report
 * the second as success. Same rule the board's own projection learned the hard
 * way (`.github-private`#809): an empty denominator is not a clean result.
 */
export async function notifyAll(kv, vapid, fetchImpl = fetch) {
  // Records from before the TTL get one now, once (#119). A failed stamp is
  // not a failed fan-out, for the same reason a failed renewal is not: the
  // next fan-out tries again, and no device should go unpushed over it.
  try {
    await stampUntimed(kv);
  } catch {
    /* stamping only; see above */
  }
  const stored = await listSubscriptions(kv);
  if (stored.length === 0) return { total: 0, sent: 0, pruned: 0, retry: 0, failed: 0, refused: 0 };

  // NOTHING OFF THE PUSH-SERVICE LIST IS FETCHED (#75), including a record that
  // /subscribe stored before it checked the host. Such a record is skipped and
  // counted, not deleted: the one delete here stays reserved for a push service
  // saying "gone", and a real device refused by a list that is too narrow comes
  // back when the list is widened. The authorizations are minted for listed
  // audiences only, so no VAPID JWT is signed for a host a caller chose.
  const subs = stored.filter((s) => isPushServiceEndpoint(s.endpoint));
  const auths = await authorizationsByAudience(subs.map((s) => s.endpoint), vapid);
  const census = { total: stored.length, sent: 0, pruned: 0, retry: 0, failed: 0, refused: stored.length - subs.length };

  for (const sub of subs) {
    const authorization = auths.get(audienceFor(sub.endpoint));
    let outcome;
    try {
      ({ outcome } = await sendPush(sub.endpoint, authorization, fetchImpl));
    } catch {
      // A transport failure is not evidence the subscription is dead — the
      // network is the thing that failed, and pruning on it would delete
      // devices for being offline at the wrong moment.
      census.retry++;
      continue;
    }
    if (outcome === "gone") {
      await deleteSubscription(kv, sub.key);
      census.pruned++;
    } else if (outcome === "ok") {
      // A DELIVERED PUSH RENEWS THE RECORD'S TTL (#75). The page renews it on
      // every load, but an approval notification opens the keeper, a different
      // origin, so a person who only ever acts on approvals never loads this
      // page and would age out while using notifications every day. A push
      // service that accepted the push still tracks the device; when it stops,
      // it says 404 or 410 and the record is pruned above. What the TTL still
      // ages out is a record that is neither accepted nor gone.
      //
      // A FAILED RENEWAL IS NOT A FAILED FAN-OUT. KV throws on a write it will
      // not take, e.g. two fan-outs renewing one key within its per-key write
      // limit. The push was delivered either way, and the next delivery or page
      // load renews it, so the error is dropped rather than leaving every later
      // device in this loop unpushed.
      try {
        await putSubscription(kv, { endpoint: sub.endpoint, keys: sub.keys });
      } catch {
        /* renewal only; see above */
      }
      census.sent++;
    }
    else if (outcome === "retry") census.retry++;
    else census.failed++;
  }
  return census;
}
