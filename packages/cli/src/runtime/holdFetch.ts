import { request } from "node:https";
import type { LookupFunction } from "node:net";
import { Readable } from "node:stream";
import { publicOnlyLookup } from "./pushSend";

/**
 * How the CLI reads a held item or manifest (WISP 404): a GET to the address the contact chose, only
 * at a name whose every address is public, checked when the connection is made (so a name that changes its answer
 * in between is refused too). No redirect is followed, no proxy, no credentials. The engine bounds the size and time.
 * A status a `Response` cannot carry (205 with a body, 600 and above, a 101) is no answer, as for a group's call node
 * (./groupCallFetch.ts): built in the request's callback, its throw went uncaught and the read never settled.
 */
export function nodeHoldFetch(lookup: LookupFunction = publicOnlyLookup): typeof fetch {
  return (input, init) => new Promise<Response>((resolve, reject) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const req = request(url, { method: "GET", lookup, agent: false, signal: init?.signal ?? undefined }, (res) => {
      const headers = new Headers();
      for (const [name, value] of Object.entries(res.headers)) if (typeof value === "string") headers.set(name, value);
      const status = res.statusCode ?? 0;
      if (status < 200 || status > 599) {
        res.destroy();
        reject(new TypeError(`The storage answered ${status}, not an HTTP status`));
        return;
      }
      // A status that has no body (205 too) is built without one, as `fetch` builds it.
      if (status === 204 || status === 205 || status === 304) { res.destroy(); resolve(new Response(null, { status, headers })); return; }
      // A redirect is answered as it came (not followed): the engine refuses any status but 2xx.
      resolve(new Response(Readable.toWeb(res) as ReadableStream<Uint8Array>, { status, headers }));
    });
    req.on("error", reject);
    // A 101 never reaches the callback: Node emits `upgrade` and drops the socket, and nothing else settles this.
    req.on("upgrade", (_res, socket) => { socket.destroy(); reject(new TypeError("The storage answered 101, not an answer")); });
    req.end();
  });
}
