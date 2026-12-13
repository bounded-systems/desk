// The private view's store: one SQLite-backed Durable Object answering the
// four KV calls /me makes (get, put with expirationTtl, delete, list by prefix).
//
// Why not a KV namespace: its id has to be committed in the deploy config
// before the deploy SHA is final, and the broker's minted (account-owned)
// tokens cannot create namespaces (bounded-systems/infra status-deploy records
// the KV namespaces API refusing that token class). A Durable Object needs no
// id: `wrangler deploy` creates it from the migration with Workers Scripts:Edit
// alone, and its storage is reachable only through this Worker.
//
// Fetch-style on purpose: no `cloudflare:workers` import, so Node tests load
// the same module and drive it with a fake `ctx.storage.sql`.

/** The one object every /me request talks to. */
export const ME_STORE_NAME = "desk-me";

export class MeStore {
  constructor(ctx, _env, { now = () => Date.now() } = {}) {
    this.sql = ctx.storage.sql;
    this.now = now;
    this.sql.exec("CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL, exp INTEGER)");
  }

  #sweep() {
    this.sql.exec("DELETE FROM kv WHERE exp IS NOT NULL AND exp <= ?", this.now());
  }

  op({ op, key, value, ttl, prefix }) {
    if (op === "get") {
      this.#sweep();
      const row = this.sql.exec("SELECT v FROM kv WHERE k = ?", key).toArray()[0];
      return row ? row.v : null;
    }
    if (op === "put") {
      const t = Number(ttl);
      const exp = Number.isFinite(t) && t > 0 ? this.now() + t * 1000 : null;
      this.sql.exec("INSERT OR REPLACE INTO kv (k, v, exp) VALUES (?, ?, ?)", key, String(value), exp);
      return null;
    }
    if (op === "delete") {
      this.sql.exec("DELETE FROM kv WHERE k = ?", key);
      return null;
    }
    if (op === "list") {
      this.#sweep();
      const p = String(prefix || "");
      const keys = this.sql
        .exec("SELECT k FROM kv WHERE substr(k, 1, ?) = ? ORDER BY k", p.length, p)
        .toArray()
        .map((r) => ({ name: r.k }));
      return { keys, list_complete: true };
    }
    throw new Error(`unknown op ${op}`);
  }

  async fetch(request) {
    if (request.method !== "POST") return new Response("method not allowed", { status: 405 });
    try {
      return Response.json({ result: this.op(await request.json()) });
    } catch (e) {
      return Response.json({ error: String(e && e.message) }, { status: 400 });
    }
  }
}

/**
 * The KV-shaped view /me uses. A Durable Object namespace binding (it has
 * idFromName) becomes a client of the one MeStore; anything else (a KV
 * namespace, the tests' fake) is used as it is.
 */
export function meStore(binding) {
  if (!binding || typeof binding.idFromName !== "function") return binding;
  const stub = binding.get(binding.idFromName(ME_STORE_NAME));
  const call = async (body) => {
    const res = await stub.fetch("https://me-store/", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const out = await res.json();
    if (!res.ok) throw new Error(`me store: ${out.error || res.status}`);
    return out.result;
  };
  return {
    get: (key) => call({ op: "get", key }),
    put: (key, value, opts = {}) => call({ op: "put", key, value, ttl: opts.expirationTtl }),
    delete: (key) => call({ op: "delete", key }),
    list: ({ prefix } = {}) => call({ op: "list", prefix }),
  };
}
