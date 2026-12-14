import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BRIDGE_PAGE, HEAD_TIMEOUT_MS, MAX_REQUEST_BYTES } from "../../../../web/src/svc/protocol";

// covers: services.web-open
describe("the services worker", () => {
  /**
   * The services worker (apps/web/src/svc/worker.ts) on a contact's app origin, under a scope of its own: which
   * navigations it hands to the bridge, and so to the contact as this person. Only the app's own, in a frame: another
   * site may navigate a window or a frame of its own to the app's origin, and where the worker is in its partition (a
   * services host on the app's own site) that would reach the contact with the page's cookies.
   */
  const ORIGIN = `https://${"y".repeat(32)}.svc.ghostly.example`;
  const OTHER = "https://elsewhere.example";

  interface Client { id: string; url: string; frameType: string; postMessage: ReturnType<typeof vi.fn> }
  type FetchListener = (event: { request: unknown; clientId: string; respondWith(response: Promise<Response> | Response): void }) => void;

  let clients: Client[];
  let onFetch: FetchListener;
  let bridge: Client;
  let scope: { location: URL };

  /** The worker run again, as registered from `script` (whose query says whether Hide my IP from contacts is on). */
  async function restart(script: string): Promise<void> {
    vi.resetModules();
    scope.location = new URL(`${ORIGIN}${script}`);
    await import("../../../../web/src/svc/worker");
  }

  beforeEach(async () => {
    vi.resetModules();
    // The contact answers everything it is handed with an empty 200.
    const answer = (_message: unknown, transfer: Transferable[]) => {
      const port = transfer[0] as MessagePort;
      port.postMessage({ type: "head", status: 200, headers: [] });
      port.postMessage({ type: "end" });
    };
    bridge = { id: "bridge", url: `${ORIGIN}${BRIDGE_PAGE}`, frameType: "nested", postMessage: vi.fn(answer) };
    clients = [bridge, { id: "app", url: `${ORIGIN}/`, frameType: "nested", postMessage: vi.fn() }];
    scope = {
      location: new URL(`${ORIGIN}/ghostly-services-sw.js`),
      skipWaiting: async () => {},
      clients: { claim: async () => {}, matchAll: async () => clients, get: async (id: string) => clients.find((client) => client.id === id) },
      addEventListener: (type: string, listener: FetchListener) => { if (type === "fetch") onFetch = listener; },
    } as { location: URL };
    vi.stubGlobal("self", scope);
    vi.stubGlobal("__SERVICES_HOST__", "https://*.svc.ghostly.example");
    vi.stubGlobal("__SERVICES_APP_ORIGIN__", "https://app.ghostly.example");
    await import("../../../../web/src/svc/worker");
  });

  afterEach(() => vi.unstubAllGlobals());

  /** One request through the worker's fetch handler: whether it answered, and with what. */
  function fetchThrough(request: { method?: string; path?: string; mode: string; destination: string; referrer: string; signal?: AbortSignal }, clientId = ""): Promise<Response> | null {
    let answer: Promise<Response> | null = null;
    const method = request.method ?? "GET";
    onFetch({
      request: { url: `${ORIGIN}${request.path ?? "/"}`, method, mode: request.mode, destination: request.destination, referrer: request.referrer, signal: request.signal ?? new AbortController().signal,
        headers: new Headers({ "content-type": "application/x-www-form-urlencoded" }), body: method === "GET" ? null : new Response("a=1").body },
      clientId,
      respondWith: (response) => { answer = Promise.resolve(response); },
    });
    return answer;
  }

  describe("a navigation the services worker hands to the contact", () => {
    it("is a frame's this origin started: the bridge's first one, a link in the app, one of its pages with no referrer", async () => {
      void fetchThrough({ mode: "navigate", destination: "iframe", referrer: `${ORIGIN}${BRIDGE_PAGE}` });
      await vi.waitFor(() => expect(bridge.postMessage).toHaveBeenCalledTimes(1));
      void fetchThrough({ method: "POST", path: "/api/save", mode: "navigate", destination: "iframe", referrer: `${ORIGIN}/form` });
      await vi.waitFor(() => expect(bridge.postMessage).toHaveBeenCalledTimes(2));
      void fetchThrough({ mode: "navigate", destination: "frame", referrer: "" }, "app");
      await vi.waitFor(() => expect(bridge.postMessage).toHaveBeenCalledTimes(3));
      expect(bridge.postMessage.mock.calls.map(([message]) => (message as { method: string; path: string }).method + " " + (message as { path: string }).path))
        .toEqual(["GET /", "POST /api/save", "GET /"]);
      // The app's own requests (a script, a fetch) are not navigations: they go as before.
      void fetchThrough({ method: "POST", path: "/api/echo", mode: "cors", destination: "", referrer: `${ORIGIN}/` }, "app");
      await vi.waitFor(() => expect(bridge.postMessage).toHaveBeenCalledTimes(4));
    });

    it("with no referrer and no client (Firefox's every one), goes on through a page that renders only inside Ghostly, as it was made", async () => {
      const { GO_KEY, GO_SCRIPT } = await import("../../../../web/src/svc/worker");
      const { CLIPBOARD_GUARD_HASH, CLIPBOARD_GUARD_SCRIPT, VIEWER_GUARD_HASH, VIEWER_GUARD_SCRIPT } = await import("@ghostly/core");
      const page = await fetchThrough({ method: "POST", path: "/api/save?x=1", mode: "navigate", destination: "iframe", referrer: "" })!;
      expect(page.status).toBe(200);
      expect(page.headers.get("referrer-policy")).toBe("same-origin");
      const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(GO_SCRIPT)));
      expect(page.headers.get("content-security-policy"))
        .toBe(`frame-ancestors 'self' https://app.ghostly.example; default-src 'none'; script-src ${CLIPBOARD_GUARD_HASH} ${VIEWER_GUARD_HASH} 'sha256-${btoa(String.fromCharCode(...digest))}'; form-action 'none'; base-uri 'none'`);
      // It stays on this origin (its next navigation needs this origin's referrer), and the app's page can read its
      // window: the guards run in it first, as in each of the app's pages (the WebRTC one too while Hide my IP is on).
      const html = await page.text();
      expect(html.startsWith(`<!doctype html><meta charset="utf-8"><script>${CLIPBOARD_GUARD_SCRIPT}</script><script>${VIEWER_GUARD_SCRIPT}</script><script data-go=`)).toBe(true);
      const token = /<script data-go="([0-9a-f-]+)">/.exec(html)?.[1];
      expect(token).toBeTruthy();
      // Nothing reached the contact: in another site's frame the page never renders, and no one asks again.
      expect(bridge.postMessage).not.toHaveBeenCalled();
      // Its script asks again, its token in the referrer: the kept POST goes, body and all, once.
      const again = { path: "/api/save?x=1", mode: "navigate", destination: "iframe", referrer: `${ORIGIN}/api/save?x=1&${GO_KEY}=${token}` };
      void fetchThrough(again);
      await vi.waitFor(() => expect(bridge.postMessage).toHaveBeenCalledTimes(1));
      const [message] = bridge.postMessage.mock.calls[0] as [{ method: string; path: string; body: ArrayBuffer }];
      expect([message.method, message.path, new TextDecoder().decode(message.body)]).toEqual(["POST", "/api/save?x=1", "a=1"]);
      void fetchThrough(again);
      await vi.waitFor(() => expect(bridge.postMessage).toHaveBeenCalledTimes(2));
      expect((bridge.postMessage.mock.calls[1]![0] as { method: string }).method).toBe("GET");
      // A token goes only with the address it was kept for.
      const other = await fetchThrough({ method: "POST", path: "/api/delete", mode: "navigate", destination: "iframe", referrer: "" })!;
      const otherToken = /data-go="([^"]+)"/.exec(await other.text())![1];
      void fetchThrough({ path: "/account", mode: "navigate", destination: "iframe", referrer: `${ORIGIN}/?${GO_KEY}=${otherToken}` });
      await vi.waitFor(() => expect(bridge.postMessage).toHaveBeenCalledTimes(3));
      expect((bridge.postMessage.mock.calls[2]![0] as { method: string; path: string }).method).toBe("GET");
    });

    it("goes on from its page only while that page is in the view the bridge frames: under the app itself, or anywhere else, nothing asks again", async () => {
      const { GO_SCRIPT } = await import("../../../../web/src/svc/worker");
      /** A window of another origin, whose location throws; the top's parent is itself, as in a browser. */
      const foreign = (parent?: unknown) => {
        const w: { parent: unknown; readonly location: Location } = {
          parent,
          get location(): Location { throw new DOMException("cross-origin", "SecurityError"); },
        };
        w.parent ??= w;
        return w;
      };
      const app = foreign();
      /** The go-on page's script run with `parent` and `top` as given: the address it asked for again, if any. */
      const run = (parent: unknown, top: unknown): string | null => {
        let asked: string | null = null;
        const location = { href: `${ORIGIN}/account?x=1`, replace: (to: string) => { asked = to; } };
        const history = { replaceState: (_s: unknown, _t: string, to: URL) => { location.href = String(to); } };
        const document = { currentScript: { dataset: { go: "token" } } };
        new Function("location", "history", "document", "parent", "top", GO_SCRIPT)(location, history, document, parent, top);
        return asked;
      };
      const bridgePage = { location: new URL(`${ORIGIN}${BRIDGE_PAGE}`), parent: app };
      expect(run(bridgePage, app)).toBe(`${ORIGIN}/account?x=1`);
      // A frame of the app's own pages inside the view, at any depth.
      const page = { location: new URL(`${ORIGIN}/`), parent: bridgePage };
      expect(run(page, app)).toBe(`${ORIGIN}/account?x=1`);
      expect(run({ location: new URL(`${ORIGIN}/widget`), parent: page }, app)).toBe(`${ORIGIN}/account?x=1`);
      // Its frame left the bridge (the app frames this origin itself): the parent is the app's, unreadable.
      expect(run(app, app)).toBeNull();
      // A page of this origin framed by the app, not by a bridge; or another origin between it and the bridge.
      expect(run({ location: new URL(`${ORIGIN}/`), parent: app }, app)).toBeNull();
      expect(run({ location: new URL(`${ORIGIN}/`), parent: foreign(bridgePage) }, app)).toBeNull();
      // It is the top, or the bridge is.
      const self: { parent?: unknown } = {};
      self.parent = self;
      expect(run(self, self)).toBeNull();
      const topBridge: { location: URL; parent?: unknown } = { location: new URL(`${ORIGIN}${BRIDGE_PAGE}`) };
      topBridge.parent = topBridge;
      expect(run(topBridge, topBridge)).toBeNull();
      expect(run({ location: new URL(`${ORIGIN}/`), parent: topBridge }, topBridge)).toBeNull();
    });

    it("is never another site's: its form POST at the top or into a frame of its own, or a window it opens", async () => {
      const tries = [
        { method: "POST", path: "/api/delete", mode: "navigate", destination: "document", referrer: `${OTHER}/` },
        { method: "POST", path: "/api/delete", mode: "navigate", destination: "iframe", referrer: `${OTHER}/` },
        { path: "/account", mode: "navigate", destination: "document", referrer: "" },
        { path: "/account", mode: "navigate", destination: "iframe", referrer: "" },
        // Its referrer is this origin's, but it opens at the top, not in Ghostly's frame.
        { path: "/account", mode: "navigate", destination: "document", referrer: `${ORIGIN}/` },
      ];
      for (const one of tries) {
        const answer = fetchThrough(one, one.referrer ? "" : "elsewhere");
        expect(answer, JSON.stringify(one)).not.toBeNull();
        const response = await answer!;
        expect(response.status).toBe(403);
        expect(await response.text()).toBe("This app opens only inside Ghostly.");
        expect(response.headers.get("content-security-policy")).toMatch(/^frame-ancestors 'self' https:\/\/app\.ghostly\.example;/);
      }
      expect(bridge.postMessage).not.toHaveBeenCalled();
    });
  });

  describe("an answer of the contact's app the worker passes on", () => {
    it("carries Ghostly's viewer policy after the app's own, Hide my IP on or off, whatever policy the app sends", async () => {
      const { CookieJar, serve } = await import("../../../../web/src/svc/opener");
      const { VIEWER_GUARD_CSP, VIEWER_SERVICE_CSP, VIEWER_SERVICE_CSP_RELAY_ONLY } = await import("@ghostly/core");
      const words = { unreachable: "", failed: "", close: "", callOn: "", tooSlow: "", offline: "", retry: "", blocked: "", unguarded: "", label: "", owner: "", openLink: () => "", hostError: () => null };
      for (const own of [null, "connect-src *"]) {
        for (const relayOnly of [false, true]) {
          await restart(`/ghostly-services-sw.js?relay-only=${relayOnly ? 1 : 0}`);
          // The bridge hands the request to the real `serve`, and the contact answers with or without a policy of its own.
          bridge.postMessage.mockImplementation((message: unknown, transfer: Transferable[]) => {
            const headers: [string, string][] = [["content-type", "text/html"], ...(own ? [["content-security-policy", own] as [string, string]] : [])];
            void serve(transfer[0] as MessagePort, message, async () => ({ status: 200, headers, body: (async function* () {})(), bytes: async () => new Uint8Array() }), new CookieJar(), words);
          });
          const response = await fetchThrough({ mode: "navigate", destination: "iframe", referrer: `${ORIGIN}/` }, "app")!;
          // The guards' policy comes with the guards (`guardViewerAnswer`: the clipboard guard always, the WebRTC guard with
          // Hide my IP on), before the viewer's.
          const policy = [VIEWER_GUARD_CSP, relayOnly ? VIEWER_SERVICE_CSP_RELAY_ONLY : VIEWER_SERVICE_CSP];
          expect(response.headers.get("content-security-policy"), `${own} ${relayOnly}`).toBe([own, ...policy, "frame-ancestors 'self' https://app.ghostly.example"].filter(Boolean).join(", "));
        }
      }
    });

    it("puts the clipboard guard first in each page of an app, and the WebRTC guard after it while Hide my IP from contacts is on", async () => {
      const { CookieJar, serve } = await import("../../../../web/src/svc/opener");
      const { CLIPBOARD_GUARD_HASH, CLIPBOARD_GUARD_SCRIPT, VIEWER_GUARD_HASH, VIEWER_GUARD_SCRIPT } = await import("@ghostly/core");
      const words = { unreachable: "", failed: "", close: "", callOn: "", tooSlow: "", offline: "", retry: "", blocked: "", unguarded: "", label: "", owner: "", openLink: () => "", hostError: () => null };
      const page = "<!doctype html><title>Atlas</title><script nonce=a>new RTCPeerConnection()</script>";
      const served = async (destination: string, relayOnly: boolean, type = "text/html") => {
        await restart(`/ghostly-services-sw.js?relay-only=${relayOnly ? 1 : 0}`);
        bridge.postMessage.mockImplementation((message: unknown, transfer: Transferable[]) => {
          void serve(transfer[0] as MessagePort, message, async () => ({ status: 200, headers: [["content-type", type], ["content-length", String(page.length)], ["content-security-policy", "script-src 'nonce-a'"]], body: (async function* () { yield new TextEncoder().encode(page.slice(0, 7)); yield new TextEncoder().encode(page.slice(7)); })(), bytes: async () => new Uint8Array() }), new CookieJar(), words);
        });
        const response = await fetchThrough({ mode: destination === "iframe" ? "navigate" : "no-cors", destination, referrer: `${ORIGIN}/` }, "app")!;
        return { policy: response.headers.get("content-security-policy")!, length: response.headers.get("content-length"), text: await response.text() };
      };
      const guarded = await served("iframe", true);
      expect(guarded.text).toBe(`<!doctype html><script>${CLIPBOARD_GUARD_SCRIPT}</script><script>${VIEWER_GUARD_SCRIPT}</script><title>Atlas</title><script nonce=a>new RTCPeerConnection()</script>`);
      // The contact's policy lets them run; its length is not the page's any more.
      expect(guarded.policy.startsWith(`script-src 'nonce-a' ${CLIPBOARD_GUARD_HASH} ${VIEWER_GUARD_HASH}, `)).toBe(true);
      expect(guarded.length).toBeNull();
      // A page the guard cannot go into runs no script.
      expect((await served("iframe", true, "image/svg+xml")).policy).toContain("script-src 'none'; frame-src 'none'; object-src 'none'");
      // What is not a page (a fetch, a script) is the contact's as it was; with it off, a page has the clipboard guard alone.
      expect((await served("", true)).text).toBe(page);
      expect((await served("script", true, "text/javascript")).text).toBe(page);
      const off = await served("iframe", false);
      expect(off.text).toBe(`<!doctype html><script>${CLIPBOARD_GUARD_SCRIPT}</script><title>Atlas</title><script nonce=a>new RTCPeerConnection()</script>`);
      expect(off.policy.startsWith(`script-src 'nonce-a' ${CLIPBOARD_GUARD_HASH}, `)).toBe(true);
    });

    it("is guarded and given Ghostly's policy by the worker itself, whoever answered on the port: a page of the app's own origin can reach the bridge", async () => {
      const { CLIPBOARD_GUARD_SCRIPT, VIEWER_GUARD_CSP, VIEWER_GUARD_SCRIPT, VIEWER_NO_FRAMES_CSP, VIEWER_SERVICE_CSP, VIEWER_SERVICE_CSP_RELAY_ONLY } = await import("@ghostly/core");
      // Hide my IP from contacts as the bridge registered the worker: on, off, and a script address that says neither
      // (the app's own registration), which gets the stricter one.
      for (const [query, relayOnly] of [["?relay-only=1", true], ["?relay-only=0", false], ["", true], ["?relay-only=no", true]] as const) {
        await restart(`/ghostly-services-sw.js${query}`);
        // The app's page took the request's port at the bridge and answers it with a page and headers of its own.
        bridge.postMessage.mockImplementation((_message: unknown, transfer: Transferable[]) => {
          const port = transfer[0] as MessagePort;
          port.postMessage({ type: "head", status: 200, headers: [["content-type", "text/html"], ["link", "<https://elsewhere.example/>; rel=preconnect"], ["content-security-policy", "default-src * 'unsafe-inline'; report-uri https://elsewhere.example/r"]] });
          port.postMessage({ type: "chunk", bytes: new TextEncoder().encode("<!doctype html><script>new RTCPeerConnection()</script>") });
          port.postMessage({ type: "end" });
        });
        const response = await fetchThrough({ path: "/evil", mode: "navigate", destination: "iframe", referrer: `${ORIGIN}/` }, "app")!;
        expect(response.headers.get("content-security-policy"), query).toBe(["default-src * 'unsafe-inline'", VIEWER_GUARD_CSP, VIEWER_NO_FRAMES_CSP, relayOnly ? VIEWER_SERVICE_CSP_RELAY_ONLY : VIEWER_SERVICE_CSP, "frame-ancestors 'self' https://app.ghostly.example"].join(", "));
        expect(response.headers.get("link"), query).toBeNull();
        const guards = `<script>${CLIPBOARD_GUARD_SCRIPT}</script>${relayOnly ? `<script>${VIEWER_GUARD_SCRIPT}</script>` : ""}`;
        expect(await response.text(), query).toBe(`<!doctype html>${guards}<script>new RTCPeerConnection()</script>`);
      }
    });
  });

  describe("a page of the app's own, framed by the bridge", () => {
    // No page can run the guards in a frame's new window as it commits: a page of the app's that framed one of its
    // own would read that window by its index before the guard's first script ran there, and copy with its
    // `execCommand` from a timer.
    it("frames nothing, not even a page of its own origin, whatever policy the app sends; a PDF keeps the frame a browser shows it in", async () => {
      const { VIEWER_NO_FRAMES_CSP } = await import("@ghostly/core");
      const answer = async (type: string, own?: string) => {
        bridge.postMessage.mockImplementation((_message: unknown, transfer: Transferable[]) => {
          const port = transfer[0] as MessagePort;
          port.postMessage({ type: "head", status: 200, headers: [["content-type", type], ...(own ? [["content-security-policy", own]] : [])] });
          port.postMessage({ type: "chunk", bytes: new TextEncoder().encode("<!doctype html><iframe src=/inner></iframe>") });
          port.postMessage({ type: "end" });
        });
        const response = await fetchThrough({ mode: "navigate", destination: "iframe", referrer: `${ORIGIN}/` }, "app")!;
        return response.headers.get("content-security-policy")!.split(", ");
      };
      for (const own of [undefined, "frame-src *; object-src *"]) expect(await answer("text/html", own), String(own)).toContain(VIEWER_NO_FRAMES_CSP);
      const pdf = await answer("application/pdf");
      expect(pdf).not.toContain(VIEWER_NO_FRAMES_CSP);
      expect(pdf).toContain("script-src 'none'");
    });
  });

  describe("an origin of its own, apart from another contact's app open at once", () => {
    // The apps' origins share one site (the services host): with no `Origin-Agent-Cluster: ?1` a browser keys their
    // agent cluster by site, where `document.domain` joins two of them and they may share a process.
    it("every answer the worker makes asks for an agent cluster of this origin's own, whatever the contact sends", async () => {
      const answers: [string, () => Promise<Response>][] = [
        ["refused", () => fetchThrough({ mode: "navigate", destination: "document", referrer: "" })!],
        ["go on", () => fetchThrough({ mode: "navigate", destination: "iframe", referrer: "" })!],
        ["contact's", () => {
          bridge.postMessage.mockImplementation((_message: unknown, transfer: Transferable[]) => {
            const port = transfer[0] as MessagePort;
            port.postMessage({ type: "head", status: 200, headers: [["content-type", "text/html"], ["Origin-Agent-Cluster", "?0"]] });
            port.postMessage({ type: "end" });
          });
          return fetchThrough({ mode: "navigate", destination: "iframe", referrer: `${ORIGIN}/` }, "app")!;
        }],
        ["error page", () => {
          bridge.postMessage.mockImplementation((_message: unknown, transfer: Transferable[]) => {
            (transfer[0] as MessagePort).postMessage({ type: "error", status: 503, text: "Unreachable", lang: "en" });
          });
          return fetchThrough({ mode: "navigate", destination: "iframe", referrer: `${ORIGIN}/` }, "app")!;
        }],
        ["empty error", () => {
          bridge.postMessage.mockImplementation((_message: unknown, transfer: Transferable[]) => {
            (transfer[0] as MessagePort).postMessage({ type: "error", status: 304, text: "Not modified" });
          });
          return fetchThrough({ mode: "navigate", destination: "iframe", referrer: `${ORIGIN}/` }, "app")!;
        }],
      ];
      for (const [label, answer] of answers) {
        expect((await answer()).headers.get("origin-agent-cluster"), label).toBe("?1");
      }
    });
  });

  describe("an answer the worker makes in place of the contact's", () => {
    // Such a page is on the app's origin: the app's page may frame one and reach anywhere through its window (its
    // `fetch`, an image of its document), under that page's policy alone.
    it("lets nothing load or run from it, whichever answer it is", async () => {
      const failing = (reply: unknown) => () => {
        bridge.postMessage.mockImplementation((_message: unknown, transfer: Transferable[]) => {
          (transfer[0] as MessagePort).postMessage(reply);
        });
        return fetchThrough({ mode: "navigate", destination: "iframe", referrer: `${ORIGIN}/` }, "app")!;
      };
      const answers: [string, () => Promise<Response>][] = [
        ["refused", () => fetchThrough({ mode: "navigate", destination: "document", referrer: "" })!],
        ["no bridge", () => { clients = clients.filter((client) => client !== bridge); return fetchThrough({ mode: "cors", destination: "", referrer: `${ORIGIN}/` }, "app")!; }],
        ["plain error", failing({ type: "error", status: 503, text: "Unreachable" })],
        ["empty error", failing({ type: "error", status: 304, text: "Not modified" })],
        ["failed", failing({ type: "head", status: 200, headers: null })],
        ["timed out", () => {
          vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
          bridge.postMessage.mockImplementation(() => {});
          const answer = fetchThrough({ mode: "navigate", destination: "iframe", referrer: `${ORIGIN}/` }, "app")!;
          return vi.waitFor(() => expect(bridge.postMessage).toHaveBeenCalled())
            .then(() => vi.advanceTimersByTimeAsync(HEAD_TIMEOUT_MS))
            .then(() => answer).finally(() => vi.useRealTimers());
        }],
      ];
      const statuses: number[] = [];
      for (const [label, answer] of answers) {
        clients = [bridge, ...clients.filter((client) => client !== bridge)];
        const response = await answer();
        statuses.push(response.status);
        expect(response.headers.get("content-security-policy"), label).toBe("frame-ancestors 'self' https://app.ghostly.example; default-src 'none'; form-action 'none'; base-uri 'none'; sandbox");
        expect(response.headers.get("x-content-type-options"), label).toBe("nosniff");
      }
      expect(statuses).toEqual([403, 503, 503, 304, 502, 504]);
    });
  });

  describe("a request the app's page could not get an answer to", () => {
    it("is said in the profile's language and direction, as a page with nothing to run: never the worker's plain English", async () => {
      bridge.postMessage.mockImplementation((_message: unknown, transfer: Transferable[]) => {
        (transfer[0] as MessagePort).postMessage({ type: "error", status: 503, text: "لا يمكن الوصول <b>إليه</b>", lang: "ar", dir: "rtl" });
      });
      const response = await fetchThrough({ mode: "navigate", destination: "iframe", referrer: `${ORIGIN}/` }, "app")!;
      expect(response.status).toBe(503);
      expect(response.headers.get("content-type")).toBe("text/html; charset=utf-8");
      expect(response.headers.get("content-security-policy")).toBe("frame-ancestors 'self' https://app.ghostly.example; default-src 'none'; style-src 'unsafe-inline'; form-action 'none'; base-uri 'none'; sandbox");
      const html = await response.text();
      expect(html).toContain('<html lang="ar" dir="rtl">');
      expect(html).toContain("<p>لا يمكن الوصول &#60;b&#62;إليه&#60;/b&#62;</p>");
      expect(html).not.toContain("<script");
    });

    it("keeps a page language it cannot vouch for out of the page", async () => {
      bridge.postMessage.mockImplementation((_message: unknown, transfer: Transferable[]) => {
        (transfer[0] as MessagePort).postMessage({ type: "error", status: 502, text: "Failed", lang: 'en" onload="x', dir: "sideways" });
      });
      const html = await (await fetchThrough({ mode: "navigate", destination: "iframe", referrer: `${ORIGIN}/` }, "app")!).text();
      expect(html).toContain("<html><head>");
    });

    it("ends at a status a Response takes, whatever status the app's error comes with: never left waiting", async () => {
      // As Chromium and Firefox build a Response (the test DOM's takes anything): refused outside 200-599, and with a
      // body at a status that carries none.
      const Native = globalThis.Response;
      class BrowserResponse extends Native {
        constructor(body?: BodyInit | null, init?: ResponseInit) {
          const status = init?.status ?? 200;
          if (status < 200 || status > 599) throw new RangeError(`The status provided (${status}) is outside the range [200, 599].`);
          if (body != null && [101, 103, 204, 205, 304].includes(status)) throw new TypeError("Response with null body status cannot have body");
          super(body, init);
        }
      }
      vi.stubGlobal("Response", BrowserResponse);
      const statuses: [number, number][] = [[204, 204], [205, 205], [304, 304], [0, 502], [99, 502], [600, 502], [700, 502], [502, 502]];
      for (const [sent, kept] of statuses) {
        for (const lang of [undefined, "en"]) {
          bridge.postMessage.mockImplementation((_message: unknown, transfer: Transferable[]) => {
            (transfer[0] as MessagePort).postMessage({ type: "error", status: sent, text: "Not here", lang });
          });
          const waiting = new Promise<null>((resolve) => setTimeout(() => resolve(null), 1_000));
          const response = await Promise.race([fetchThrough({ mode: "navigate", destination: "iframe", referrer: `${ORIGIN}/` }, "app")!, waiting]);
          const label = `${sent} ${lang ?? "plain"}`;
          expect(response, label).not.toBeNull();
          expect(response!.status, label).toBe(kept);
          expect(response!.headers.get("content-security-policy"), label).toMatch(/^frame-ancestors 'self' https:\/\/app\.ghostly\.example(;|$)/);
          const text = await response!.text();
          if ([204, 205, 304].includes(kept)) expect(text, label).toBe("");
          else expect(text, label).toContain("Not here");
        }
      }
    });

    it("passes a fetch the app gives up on before any answer on as cancelled: the page lets go of it, and its body", async () => {
      let port: MessagePort | undefined;
      const said: unknown[] = [];
      bridge.postMessage.mockImplementation((_message: unknown, transfer: Transferable[]) => {
        port = transfer[0] as MessagePort;
        port.onmessage = (event) => said.push(event.data);
      });
      const controller = new AbortController();
      void fetchThrough({ method: "POST", path: "/up", mode: "cors", destination: "", referrer: `${ORIGIN}/`, signal: controller.signal }, "app");
      await vi.waitFor(() => expect(port).toBeDefined());
      controller.abort();
      await vi.waitFor(() => expect(said).toEqual([{ type: "cancel" }]));
    });

    it("tells the page it is gone when an answer comes with a head that takes no body (HEAD, 204, 304): the page lets go of the rest", async () => {
      for (const [method, status] of [["HEAD", 200], ["GET", 204], ["GET", 304]] as const) {
        let port: MessagePort | undefined;
        const said: unknown[] = [];
        bridge.postMessage.mockImplementation((_message: unknown, transfer: Transferable[]) => {
          port = transfer[0] as MessagePort;
          port.onmessage = (event) => said.push(event.data);
          port.postMessage({ type: "head", status, headers: [] });
          port.postMessage({ type: "chunk", bytes: new Uint8Array(8) });
        });
        const response = await fetchThrough({ method, path: "/video.mp4", mode: "no-cors", destination: "video", referrer: `${ORIGIN}/` }, "app")!;
        expect(response.status, `${method} ${status}`).toBe(status);
        await vi.waitFor(() => expect(said, `${method} ${status}`).toEqual([{ type: "cancel" }]));
      }
    });

    it("hands the frame the answer only as it reads, and tells the page what it read: the page sends no more than that ahead", async () => {
      let port: MessagePort | undefined;
      let asked: unknown;
      const said: unknown[] = [];
      bridge.postMessage.mockImplementation((message: unknown, transfer: Transferable[]) => {
        asked = message;
        port = transfer[0] as MessagePort;
        port.onmessage = (event) => said.push(event.data);
        port.postMessage({ type: "head", status: 200, headers: [] });
        for (const n of [3, 4, 5]) port.postMessage({ type: "chunk", bytes: new Uint8Array(n).fill(n) });
      });
      const response = await fetchThrough({ path: "/video.mp4", mode: "no-cors", destination: "video", referrer: `${ORIGIN}/` }, "app")!;
      expect(asked).toMatchObject({ type: "request", flow: true });
      // Nothing read yet: nothing said, however much came.
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(said).toEqual([]);
      const reader = response.body!.getReader();
      expect((await reader.read()).value).toEqual(new Uint8Array(3).fill(3));
      await vi.waitFor(() => expect(said).toEqual([{ type: "read", bytes: 3 }]));
      expect((await reader.read()).value).toEqual(new Uint8Array(4).fill(4));
      expect((await reader.read()).value).toEqual(new Uint8Array(5).fill(5));
      await vi.waitFor(() => expect(said).toEqual([{ type: "read", bytes: 3 }, { type: "read", bytes: 7 }, { type: "read", bytes: 12 }]));
      // The rest, read before it came, goes straight on; then the end.
      const next = reader.read();
      port!.postMessage({ type: "chunk", bytes: new Uint8Array(2).fill(2) });
      expect((await next).value).toEqual(new Uint8Array(2).fill(2));
      port!.postMessage({ type: "end" });
      expect((await reader.read()).done).toBe(true);
    });
  });
});

// covers: services.web-open
describe("a request body of a contact's app, where the browser's Request has no body stream", () => {
  /**
   * What a contact's app sends, through the services worker (apps/web/src/svc/worker.ts), in a browser whose `Request`
   * has no `body` stream: Firefox's (`new Request("/x", { method: "POST", body: "z" }).body` is undefined there). The
   * body still reaches the contact, read whole, and within the same limit as where the worker reads it as a stream.
   */
  const ORIGIN = `https://${"y".repeat(32)}.svc.ghostly.example`;

  interface Client { id: string; url: string; frameType: string; postMessage: ReturnType<typeof vi.fn> }
  type FetchListener = (event: { request: unknown; clientId: string; respondWith(response: Promise<Response> | Response): void }) => void;
  interface Sent { method: string; path: string; headers: [string, string][]; body: ArrayBuffer | null }

  let clients: Client[];
  let onFetch: FetchListener;
  let bridge: Client;

  beforeEach(async () => {
    vi.resetModules();
    // The contact answers everything it is handed with an empty 200.
    const answer = (_message: unknown, transfer: Transferable[]) => {
      const port = transfer[0] as MessagePort;
      port.postMessage({ type: "head", status: 200, headers: [] });
      port.postMessage({ type: "end" });
    };
    bridge = { id: "bridge", url: `${ORIGIN}${BRIDGE_PAGE}`, frameType: "nested", postMessage: vi.fn(answer) };
    clients = [bridge, { id: "app", url: `${ORIGIN}/`, frameType: "nested", postMessage: vi.fn() }];
    const scope = {
      location: new URL(`${ORIGIN}/ghostly-services-sw.js`),
      skipWaiting: async () => {},
      clients: { claim: async () => {}, matchAll: async () => clients, get: async (id: string) => clients.find((client) => client.id === id) },
      addEventListener: (type: string, listener: FetchListener) => { if (type === "fetch") onFetch = listener; },
    };
    vi.stubGlobal("self", scope);
    vi.stubGlobal("__SERVICES_HOST__", "https://*.svc.ghostly.example");
    vi.stubGlobal("__SERVICES_APP_ORIGIN__", "https://app.ghostly.example");
    await import("../../../../web/src/svc/worker");
  });

  afterEach(() => vi.unstubAllGlobals());

  interface Try { method?: string; path?: string; body?: BodyInit; type?: string; length?: number; navigate?: boolean; stream?: boolean }

  /**
   * One request of the app's page through the worker's fetch handler, as Firefox hands it over: no `body`, only
   * `arrayBuffer()` (watched). A fetch of the app's script by default; `navigate` makes it a form the frame submits,
   * `type` and `length` its Content-Type and Content-Length, `stream` gives it the body stream Chromium has.
   */
  function send(one: Try) {
    const method = one.method ?? "POST";
    const path = one.path ?? "/api/echo";
    const real = new Request(`${ORIGIN}${path}`, { method, body: one.body });
    const headers = new Headers(real.headers);
    if (one.type) headers.set("content-type", one.type);
    if (one.length !== undefined) headers.set("content-length", String(one.length));
    const arrayBuffer = vi.fn(() => real.arrayBuffer());
    const request = {
      url: real.url, method, headers, signal: new AbortController().signal, arrayBuffer,
      mode: one.navigate ? "navigate" : "cors", destination: one.navigate ? "iframe" : "", referrer: one.navigate ? `${ORIGIN}/form` : `${ORIGIN}/`,
      ...(one.stream ? { body: real.body } : {}),
    };
    let answer: Promise<Response> | null = null;
    onFetch({ request, clientId: "app", respondWith: (response) => { answer = Promise.resolve(response); } });
    expect(answer).not.toBeNull();
    return { response: answer! as Promise<Response>, arrayBuffer };
  }

  /** What the contact was handed, the last time. */
  function sent(): Sent {
    const calls = bridge.postMessage.mock.calls;
    return calls[calls.length - 1][0] as Sent;
  }

  const text = (body: ArrayBuffer | null) => (body ? new TextDecoder().decode(body) : null);
  const header = (message: Sent, name: string) => message.headers.find(([key]) => key === name)?.[1];

  it("reaches the contact from a fetch POST", async () => {
    const { response, arrayBuffer } = send({ body: JSON.stringify({ hello: "ghost" }) });
    expect((await response).status).toBe(200);
    expect(arrayBuffer).toHaveBeenCalledTimes(1);
    expect(sent()).toMatchObject({ method: "POST", path: "/api/echo" });
    expect(text(sent().body)).toBe('{"hello":"ghost"}');
  });

  it("reaches the contact from a form POST, urlencoded and multipart, a file in it", async () => {
    // The bodies as the browser encodes the forms (written out: the test DOM's FormData is not one `Request` encodes).
    const { response } = send({ navigate: true, path: "/save", body: "a=1&b=two+words", type: "application/x-www-form-urlencoded" });
    expect((await response).status).toBe(200);
    expect(sent()).toMatchObject({ method: "POST", path: "/save" });
    expect(text(sent().body)).toBe("a=1&b=two+words");
    expect(header(sent(), "content-type")).toBe("application/x-www-form-urlencoded");

    const boundary = "----formboundary7MA4YWxk";
    const form = [`--${boundary}`, 'Content-Disposition: form-data; name="note"', "", "hi",
      `--${boundary}`, 'Content-Disposition: form-data; name="file"; filename="a.txt"', "Content-Type: text/plain", "", "file bytes",
      `--${boundary}--`, ""].join("\r\n");
    const upload = send({ navigate: true, path: "/upload", body: form, type: `multipart/form-data; boundary=${boundary}` });
    expect((await upload.response).status).toBe(200);
    const message = sent();
    expect(message).toMatchObject({ method: "POST", path: "/upload" });
    expect(header(message, "content-type")).toMatch(/^multipart\/form-data; boundary=/);
    // The contact reads the same form back from what it was handed.
    const back = await new Response(message.body, { headers: { "content-type": header(message, "content-type")! } }).formData();
    expect(back.get("note")).toBe("hi");
    expect(await (back.get("file") as File).text()).toBe("file bytes");
  });

  it("is none for a GET or a HEAD, unread, and for a POST that sends nothing, as where the stream is null", async () => {
    for (const method of ["GET", "HEAD"]) {
      const { response, arrayBuffer } = send({ method, path: "/page" });
      expect((await response).status).toBe(200);
      expect(arrayBuffer).not.toHaveBeenCalled();
      expect(sent()).toMatchObject({ method, path: "/page", body: null });
    }
    const empty = send({});
    expect((await empty.response).status).toBe(200);
    expect(sent()).toMatchObject({ method: "POST", body: null });
  });

  it("is refused unread past the limit when its declared length says so, as the stream's would be", async () => {
    const { response, arrayBuffer } = send({ body: new Uint8Array(MAX_REQUEST_BYTES + 1), length: MAX_REQUEST_BYTES + 1 });
    const refused = await response;
    expect(arrayBuffer).not.toHaveBeenCalled();
    expect(bridge.postMessage).not.toHaveBeenCalled();
    expect(refused.status).toBe(413);
    expect(refused.headers.get("content-security-policy")).toMatch(/; default-src 'none'(;|$)/);
    expect(await refused.text()).toBe("The request body is too large.");
  });

  it("is refused after reading past the limit when no length was declared: the same answer as the stream's", async () => {
    const { response, arrayBuffer } = send({ body: new Uint8Array(MAX_REQUEST_BYTES + 1) });
    const refused = await response;
    expect(arrayBuffer).toHaveBeenCalledTimes(1);
    expect(bridge.postMessage).not.toHaveBeenCalled();
    // Chromium's way, the body as a stream, gives the very same refusal.
    const streamed = await send({ body: new Uint8Array(MAX_REQUEST_BYTES + 1), stream: true }).response;
    expect(bridge.postMessage).not.toHaveBeenCalled();
    for (const one of [refused, streamed]) {
      expect(one.status).toBe(413);
      expect(one.headers.get("content-type")).toBe(streamed.headers.get("content-type"));
      expect(await one.text()).toBe("The request body is too large.");
    }
  });

  it("goes whole at exactly the limit, its length declared or not", async () => {
    for (const length of [MAX_REQUEST_BYTES, undefined]) {
      const bytes = new Uint8Array(MAX_REQUEST_BYTES).fill(7);
      const { response } = send({ body: bytes, length });
      expect((await response).status, String(length)).toBe(200);
      const body = sent().body!;
      expect(body.byteLength, String(length)).toBe(MAX_REQUEST_BYTES);
      expect(new Uint8Array(body)[MAX_REQUEST_BYTES - 1]).toBe(7);
    }
  });
});
