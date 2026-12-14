import { request } from "node:https";
import { isIP, type LookupFunction } from "node:net";
import { Readable } from "node:stream";
import { isPublicIp, publicOnlyLookup } from "./pushSend";

const MAX_REDIRECTS = 5;

/**
 * How the CLI reads an identity's proof and public data (WISP 300, PUBLIC-PROFILES.md) at the address a contact named:
 * HTTPS GET only at a public address, or at a name whose every address is public, checked when the connection is made
 * (so a name that changes its answer after the engine's own check is refused too). No proxy. A redirect is refused
 * unless asked for, and each hop is checked the same way. The engine bounds the size and time (`boundedIdentityFetch`).
 * A status a `Response` cannot carry (205 with a body, 600 and above, a 101) is no answer, as for a group's call node
 * (./groupCallFetch.ts): built in the request's callback, its throw went uncaught and the read never settled.
 */
export function nodePublicFetch(lookup: LookupFunction = publicOnlyLookup): typeof fetch {
  const get = (url: URL, headers: Headers, signal: AbortSignal | undefined) => new Promise<Response>((resolve, reject) => {
    if (url.protocol !== "https:") return reject(new TypeError("Only HTTPS is read"));
    // Node does not look up an address written in the URL: it is checked here.
    const host = url.hostname.replace(/^\[|\]$/g, "");
    if (isIP(host) && !isPublicIp(host)) return reject(new TypeError(`${host} is not a public address`));
    const req = request(url, { method: "GET", headers: Object.fromEntries(headers), lookup, agent: false, signal }, (res) => {
      const out = new Headers();
      for (const [name, value] of Object.entries(res.headers)) if (typeof value === "string") out.set(name, value);
      const status = res.statusCode ?? 0;
      if (status < 200 || status > 599) {
        res.destroy();
        reject(new TypeError(`The server answered ${status}, not an HTTP status`));
        return;
      }
      // A status that has no body (205 too) is built without one, as `fetch` builds it.
      if (status === 204 || status === 205 || status === 304) { res.destroy(); resolve(new Response(null, { status, headers: out })); return; }
      resolve(new Response(Readable.toWeb(res) as ReadableStream<Uint8Array>, { status, headers: out }));
    });
    req.on("error", reject);
    // A 101 never reaches the callback: Node emits `upgrade` and drops the socket, and nothing else settles this.
    req.on("upgrade", (_res, socket) => { socket.destroy(); reject(new TypeError("The server answered 101, not an answer")); });
    req.end();
  });
  return async (input, init) => {
    let url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    if ((init?.method ?? "GET").toUpperCase() !== "GET") throw new TypeError("Only GET is sent");
    const headers = new Headers(init?.headers);
    const signal = init?.signal ?? undefined;
    for (let hops = 0; ; hops++) {
      const response = await get(url, headers, signal);
      const location = response.headers.get("location");
      if (response.status < 300 || response.status > 399 || !location || init?.redirect === "manual") {
        if (hops) Object.defineProperties(response, { url: { value: url.href }, redirected: { value: true } });
        return response;
      }
      await response.body?.cancel();
      if (init?.redirect !== "follow" || hops >= MAX_REDIRECTS) throw new TypeError("Redirect refused");
      url = new URL(location, url);
    }
  };
}

/**
 * How the CLI asks a Lightning address or LNURL service (WISP 205 § Transport), its redirects and its callback: as an
 * identity's address, at a name whose every address is public when it connects. The engine follows each redirect
 * itself (`redirect: "manual"`) and checks names only. A service the person named on this machine itself (a test
 * server, plain HTTP allowed) is asked as named.
 */
export function nodeLnurlFetch(lookup: LookupFunction = publicOnlyLookup, local: typeof fetch = (...request) => globalThis.fetch(...request)): typeof fetch {
  const publicFetch = nodePublicFetch(lookup);
  return (input, init) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    return ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) ? local(input, init) : publicFetch(input, init);
  };
}
