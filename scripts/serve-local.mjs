#!/usr/bin/env node
// desk off Cloudflare: the same Worker, served by node:http, for an instance that
// lives on one machine behind its own gate (a tailnet desk behind tailnet identity).
//
// Nothing here selects or renders: every request goes to src/worker.js's fetch, so a
// row is claimable on this desk exactly when it is claimable on desk.bounded.tools.
//
// Configuration is the Worker's own vars, read from this process's environment
// (README, "Configuration"), plus:
//   DESK_LISTEN   host:port to listen on (default 127.0.0.1:8790). Loopback by
//                 default: the gate is whatever fronts this (Caddy, a tailnet proxy).
// A *_FEED_URL may be a file: URL, read from disk on every request, so a producer
// on the same machine writes a file and never publishes it anywhere.
import http from "node:http";
import { readFile } from "node:fs/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import worker from "../src/worker.js";

/** fetch, except that a file: URL is read from disk. */
export function withFileFeeds(realFetch) {
  return async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (!url.startsWith("file:")) return realFetch(input, init);
    try {
      return new Response(await readFile(fileURLToPath(url)), {
        status: 200, headers: { "content-type": "application/json" },
      });
    } catch (err) {
      return new Response(`${err.code ?? "error"}\n`, { status: 404, statusText: "Not Found" });
    }
  };
}

/** A node:http handler that answers with the Worker. */
export function handler(env) {
  return async (req, res) => {
    try {
      const host = String(req.headers.host ?? "localhost").toLowerCase();
      const method = req.method ?? "GET";
      const chunks = [];
      if (method !== "GET" && method !== "HEAD") for await (const c of req) chunks.push(c);
      const request = new Request(`https://${host}${req.url}`, {
        method,
        headers: Object.entries(req.headers).flatMap(([k, v]) =>
          Array.isArray(v) ? v.map((x) => [k, x]) : v === undefined ? [] : [[k, v]]),
        body: chunks.length ? Buffer.concat(chunks) : undefined,
      });
      const out = await worker.fetch(request, env);
      res.writeHead(out.status, Object.fromEntries(out.headers));
      res.end(method === "HEAD" ? undefined : Buffer.from(await out.arrayBuffer()));
    } catch (err) {
      res.writeHead(500, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
      res.end(`desk: ${err.message}\n`);
    }
  };
}

/** Start the server; resolves to it once it is listening. */
export function serve(env = process.env, listen = env.DESK_LISTEN || "127.0.0.1:8790") {
  globalThis.fetch = withFileFeeds(globalThis.fetch);
  const at = listen.lastIndexOf(":");
  const server = http.createServer(handler({ ...env }));
  return new Promise((resolve) =>
    server.listen(Number(listen.slice(at + 1)), listen.slice(0, at), () => resolve(server)));
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const server = await serve();
  const { address, port } = server.address();
  console.log(`desk: serving on ${address}:${port}`);
}
