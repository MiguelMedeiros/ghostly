import { beforeEach, describe, expect, it, vi } from "vitest";
import { fire, settle, type FakeWorld } from "./fakeChrome";
import { engineControl, okResponse, resetEngine } from "./fakeEngine";
import { OTHER_PEER, OTHER_TAG, PEER, SERVICE, TAG, askPeer, bodyText, bootExtension, endBootPeer, engine, openViewer, pauseRequest } from "./extension";
import servicesEn from "../../ui/src/locales/en/services.json";
import { CLIPBOARD_GUARD_HASH, CLIPBOARD_GUARD_SCRIPT, VIEWER_GUARD_CSP } from "@ghostly/core";

// covers: extension.engine, services.open, payments.external

vi.mock("@ghostly/browser/engine/server", async () => (await import("./fakeEngine")).engineServerModule);

let world: FakeWorld;

beforeEach(async () => {
  resetEngine();
  world = await bootExtension();
});

const send = (message: unknown) => world.chrome.runtime.sendMessage(message);

/** The error class of the modules the extension loaded (fresh per boot), so `instanceof` holds in there. */
async function httpError(code: string, message: string): Promise<Error> {
  const { GhostlyHttpError } = await import("@ghostly/core");
  return new GhostlyHttpError(code, message);
}

describe("the service worker keeps one peer", () => {
  it("creates the offscreen document once, however many pages ask at the same time", async () => {
    const replies = await Promise.all([1, 2, 3].map(() => send({ target: "background", type: "ensure-engine" })));
    expect(replies).toEqual([{ ok: true }, { ok: true }, { ok: true }]);
    expect(world.callsTo("offscreen.createDocument")).toEqual([
      [{ url: "offscreen.html", reasons: ["WEB_RTC"], justification: expect.stringContaining("WebRTC") }],
    ]);
    // Iroh runs in the page here too (WISP 102, relay only), loaded on first use.
    // A new profile's Mainnet wallets are made by the peer, never under test (see defaultWalletsAllowed).
    expect(engine().options).toEqual({ platform: "extension", irohWeb: true, apps: false, defaultWallets: expect.any(Function), localFetch: expect.any(Function) });

    // Later asks find the document and only check that the peer answers.
    expect(await send({ target: "background", type: "ensure-engine" })).toEqual({ ok: true });
    expect(world.callsTo("offscreen.createDocument")).toHaveLength(1);
  });

  it("starts the peer when the browser starts or the extension is installed", async () => {
    fire(world.chrome.runtime.onStartup);
    await settle();
    expect(world.callsTo("offscreen.createDocument")).toHaveLength(1);
    fire(world.chrome.runtime.onInstalled, { reason: "update", previousVersion: "1.0.0" });
    await settle();
    expect(world.callsTo("offscreen.createDocument")).toHaveLength(1);
    // An update opens nothing: the person is somewhere else.
    expect(world.callsTo("tabs.create")).toEqual([]);
  });

  it("opens the app in a tab on a first install, once the peer runs", async () => {
    fire(world.chrome.runtime.onInstalled, { reason: "install" });
    await settle();
    expect(world.callsTo("offscreen.createDocument")).toHaveLength(1);
    expect(world.callsTo("tabs.create")).toEqual([[world.chrome.runtime.getURL("app.html")]]);
  });

  it("opens the tab on a first install even when the peer does not start, so the page can say why", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    try {
      // The document the worker made as it loaded went away, and the next one's script never listens.
      world.endOffscreen();
      world.onCreateDocument = async () => {};
      fire(world.chrome.runtime.onInstalled, { reason: "install" });
      // Its wait, then a new document's in its place.
      await vi.advanceTimersByTimeAsync(2 * 100 * 50 + 1000);
      expect(world.callsTo("tabs.create")).toEqual([[world.chrome.runtime.getURL("app.html")]]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("says so when the peer never answers", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    try {
      // The document the worker made as it loaded went away; the next one is created but its script never listens.
      world.endOffscreen();
      world.onCreateDocument = async () => {};
      const reply = send({ target: "background", type: "ensure-engine" });
      await vi.advanceTimersByTimeAsync(2 * 100 * 50 + 1000);
      expect(await reply).toEqual({ ok: false, error: expect.stringContaining("did not start") });
      // The silent document went, and the one made in its place was waited on too.
      expect(world.callsTo("offscreen.closeDocument")).toHaveLength(1);
      expect(world.callsTo("offscreen.createDocument")).toHaveLength(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("waits for the chats to be restored before saying the engine is there, not for every link to start", async () => {
    let restored!: () => void;
    // The peer the worker started as it loaded went away; the next one is slow to restore its chats, and its links are
    // still starting (paced, seconds at hundreds of chats) when the page is let in: they never finish here.
    world.endOffscreen();
    engineControl().restored = new Promise<void>((resolve) => (restored = resolve));
    engineControl().ready = new Promise<void>(() => {});
    let answered = false;
    const reply = send({ target: "background", type: "ensure-engine" }).then((r) => ((answered = true), r));
    await settle();
    expect(answered).toBe(false);
    restored();
    expect(await reply).toEqual({ ok: true });

    // The page connects then, and is sent the chats as they are (`attach`'s `restored`); what it sends goes to the peer.
    const { extensionHost } = await world.load("page", () => import("../src/host.ts"));
    const connection = await extensionHost.connect(() => {}, () => {});
    const server = engineControl().servers.at(-1)!;
    expect(server.attachedWith).toEqual([[undefined, { newest: 400, marks: true, since: undefined, restored: true }]]);
    connection.send({ id: 1, method: "sendMessage", params: { linkId: "chat-1", text: "hi" } } as never);
    await settle();
    expect(server.handled.map((h) => h.request)).toEqual([{ id: 1, method: "sendMessage", params: { linkId: "chat-1", text: "hi" } }]);
  });
});

describe("messages nobody should act on", () => {
  it.each([
    ["an unknown background type", { target: "background", type: "reload-everything" }],
    ["an unknown engine type", { target: "engine", type: "export-keys" }],
    ["an unknown target", { target: "wallet", type: "ensure-engine" }],
    ["no target", { type: "ensure-engine" }],
    ["null", null],
    ["a string", "ensure-engine"],
    ["a number", 42],
  ])("%s gets no answer and does nothing", async (_, message) => {
    const before = world.calls.length;
    await expect(send(message)).rejects.toThrow("message port closed");
    expect(world.calls.slice(before).map((c) => c.api)).toEqual(["runtime.sendMessage"]);
  });

  it("nothing outside the extension is heard: no external listeners at all", async () => {
    await send({ target: "background", type: "ensure-engine" });
    expect(world.chrome.runtime.onMessageExternal.hasListeners()).toBe(false);
    expect(world.chrome.runtime.onConnectExternal.hasListeners()).toBe(false);
  });
});

describe("open-payment-link", () => {
  it.each([
    "lightning:lnbc2500u1pvjluezpp5qqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqypq",
    "lightning:LNURL1DP68GURN8GHJ7UM9WFMXJCM99E3K7MF0V9CXJ0M385EKVCENXC6R2C35XVUKXEFCV5MKVV34X5EKZD3EV56NYD3HXQURZEPEXEJXXEPNXSCRVWFNV9NXZCN9XQ6XYEFHVGCXXCMYXYMNSERXFQ5FNS",
    "bitcoin:bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq?amount=0.0001&label=Coffee&lightning=lnbc1x",
    "bitcoin:BC1QAR0SRRR7XFKVY5L643LYDNW9RE59GTZZWF5MDQ?ark=tark1q",
    // A label and message as the app writes them (apps/ui/src/lib/parse/money-bitcoin.ts bip21Uri).
    "bitcoin:bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq?amount=0.0001&label=Bob%27s%20%28Tue%29&message=Thanks%21%2A%7E",
    // As apps/ui/src/lib/parse/money-monero.ts writes it.
    "monero:4AzKEX4gXdJdNeM6dfiBFL7kqund3HYGvMBF3ttsNd9SfzgYB6L7ep1Yg1osYJzLdaKAYSLVh6e6jKnAuzj3bw1oGy9kXCb?tx_amount=0.25&tx_description=Rent%20%28May%29",
  ])("hands %s to the system's wallet", async (uri) => {
    expect(await send({ target: "background", type: "open-payment-link", uri })).toEqual({ ok: true });
    expect(world.callsTo("tabs.create")).toEqual([[uri]]);
  });

  it.each([
    "https://evil.example/pay",
    "javascript:alert(1)",
    "data:text/html,<script>alert(1)</script>",
    "chrome://settings",
    "file:///etc/passwd",
    "lightning:",
    "LIGHTNING:LNBC1",
    "lightning:lnbc1 x",
    "lightning:lnbc1\n",
    "lightning:lnbc1<script>",
    "bitcoin:bc1q?label=a#fragment",
    "bitcoin:bc1q/../../x",
    `lightning:${"a".repeat(4097)}`,
    "",
    42,
    null,
    // Coerced to "lightning:lnbc1" by a regex test, were the type not checked first.
    ["lightning:lnbc1"],
    { href: "lightning:lnbc1" },
  ])("refuses %s without opening anything", async (uri) => {
    expect(await send({ target: "background", type: "open-payment-link", uri })).toEqual({ ok: false, error: "Not a payment link" });
    expect(world.callsTo("tabs.create")).toEqual([]);
  });
});

describe("the page and the peer talk over the 'ui' port", () => {
  it("connects through the host: engine first, then a port the peer attaches to", async () => {
    const { extensionHost } = await world.load("page", () => import("../src/host.ts"));
    const received: unknown[] = [];
    let disconnected = false;
    const connection = await extensionHost.connect(
      (message) => received.push(message),
      () => (disconnected = true),
    );
    const server = engine();
    // The worker's own pings came first, as it loaded.
    const ensured = world.calls.findIndex((c) => c.api === "runtime.sendMessage" && (c.args[0] as { type?: string }).type === "ensure-engine");
    expect(ensured).toBeGreaterThanOrEqual(0);
    expect(ensured).toBeLessThan(world.calls.findIndex((c) => c.api === "runtime.connect"));
    expect(server.attached).toHaveLength(1);

    connection.send({ id: 1, method: "getState", params: [] } as never);
    await settle();
    expect(server.handled.map((h) => h.request)).toEqual([{ id: 1, method: "getState", params: [] }]);
    expect(server.handled[0].client).toBe(server.attached[0]);

    server.attached[0].post({ kind: "state", state: { links: [] } } as never);
    await settle();
    expect(received).toEqual([{ kind: "state", state: { links: [] } }]);

    // The peer's end closes (the offscreen document went away): the page hears it.
    expect(disconnected).toBe(false);
    world.ports[0].receiver.disconnect();
    await settle();
    expect(disconnected).toBe(true);
  });

  it("sends a page that connects each chat's newest page, not every whole history, and the rest of one it asks for", async () => {
    // Every chat's whole history went to each tab opened or reloaded, as JSON: about 20 MiB for 50 chats of 2,000.
    const { extensionHost } = await world.load("page", () => import("../src/host.ts"));
    const connection = await extensionHost.connect(() => {}, () => {});
    const server = engine();
    expect(server.attachedWith).toEqual([[undefined, { newest: 400, marks: true, since: undefined, restored: true }]]);

    connection.send({ kind: "history", linkId: "chat-1" });
    await settle();
    expect(server.histories).toEqual([{ client: server.attached[0], linkId: "chat-1" }]);
    // Not an engine call.
    expect(server.handled).toEqual([]);
  });

  it("attaches a page with the mark its pages last mirrored, which its port's name carries", async () => {
    // Each tab opened or reloaded got every chat's newest 400 rows again, though the stored chats had them all.
    const { extensionHost } = await world.load("page", () => import("../src/host.ts"));
    await extensionHost.connect(() => {}, () => {}, { epoch: "8f9c2c5e-4a51-4f43-9d6b-0a1c2b3d4e5f", mark: 1234 });
    const server = engine();
    expect(server.attachedWith).toEqual([[undefined, { newest: 400, marks: true, since: { epoch: "8f9c2c5e-4a51-4f43-9d6b-0a1c2b3d4e5f", mark: 1234 }, restored: true }]]);
  });

  it.each(["ui ", "ui epoch", "ui epoch -1", "ui epoch 1 2", "uix epoch 1"])("ignores a port named %j", async (name) => {
    await send({ target: "background", type: "ensure-engine" });
    world.chrome.runtime.connect({ name });
    await settle();
    expect(engine().attached).toEqual([]);
  });

  it("detaches the page when its port closes", async () => {
    await send({ target: "background", type: "ensure-engine" });
    const port = world.chrome.runtime.connect({ name: "ui" });
    const server = engine();
    expect(server.attached).toHaveLength(1);
    port.disconnect();
    await settle();
    expect(server.detached).toEqual(server.attached);
  });

  it("ignores ports by any other name", async () => {
    await send({ target: "background", type: "ensure-engine" });
    const port = world.chrome.runtime.connect({ name: "devtools" });
    port.postMessage({ id: 1, method: "exportIdentity", params: [] });
    await settle();
    expect(engine().attached).toEqual([]);
    expect(engine().handled).toEqual([]);
  });

  it("fails the page's connect when the peer cannot start", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    try {
      world.endOffscreen();
      world.onCreateDocument = async () => {};
      const { extensionHost } = await world.load("page", () => import("../src/host.ts"));
      const connecting = extensionHost.connect(() => {}, () => {});
      const failed = expect(connecting).rejects.toThrow("did not start");
      await vi.advanceTimersByTimeAsync(11_000);
      await failed;
      expect(world.callsTo("runtime.connect")).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("viewer tabs", () => {
  it("opens one tab bound to one contact's service, intercepting only the virtual origin", async () => {
    const tabId = await openViewer(world);
    expect(world.callsTo("tabs.create")).toEqual([["about:blank"]]);
    expect(world.session.get(`viewer:${tabId}`)).toEqual({ peerPubKeyZ32: PEER, serviceId: SERVICE, tag: TAG, page: expect.objectContaining({ lang: "en", dir: "ltr" }) });
    expect(world.callsTo("debugger.attach")).toEqual([[{ tabId }, "1.3"]]);
    expect(world.callsTo("debugger.sendCommand").map(([, method, params]) => [method, params])).toEqual([
      ["Fetch.enable", { patterns: [{ urlPattern: "https://*.invalid/*", requestStage: "Request" }] }],
      ["Page.enable", undefined],
      ["Page.addScriptToEvaluateOnNewDocument", { source: CLIPBOARD_GUARD_SCRIPT }],
    ]);
    expect(world.tabs.get(tabId)!.url).toBe(`https://${SERVICE}.${PEER}.${TAG}.invalid/`);
  });

  it("runs the clipboard guard in each new document of the tab as it commits, from before the app's first page", async () => {
    // DevTools runs it in every new document of the tab, frames included, before the app's first page.
    await openViewer(world);
    const sent = world.calls.findIndex(({ api, args }) => api === "debugger.sendCommand" && args[1] === "Page.addScriptToEvaluateOnNewDocument");
    const navigated = world.calls.findIndex(({ api }) => api === "tabs.update");
    expect(sent).toBeGreaterThanOrEqual(0);
    expect(world.calls[sent].args[2]).toEqual({ source: CLIPBOARD_GUARD_SCRIPT });
    expect(navigated).toBeGreaterThan(sent);
  });

  it("opens the same contact's app in another origin for another profile's chat with them", async () => {
    // Every Ghostly profile shares the browser's storage: the origin is all that keeps the app's cookies,
    // storage and sessions in one profile, and out of reach once that chat is cleared or deleted (WISP 04).
    const mine = await openViewer(world);
    const theirs = await openViewer(world, PEER, SERVICE, OTHER_TAG);
    expect(world.tabs.get(mine)!.url).toBe(`https://${SERVICE}.${PEER}.${TAG}.invalid/`);
    expect(world.tabs.get(theirs)!.url).toBe(`https://${SERVICE}.${PEER}.${OTHER_TAG}.invalid/`);
    for (const [tabId, other] of [[mine, OTHER_TAG], [theirs, TAG]] as const) {
      for (const url of [`https://${SERVICE}.${PEER}.${other}.invalid/`, `https://${SERVICE}.${PEER}.invalid/`]) {
        const answer = await pauseRequest(world, tabId, { url });
        expect(answer, url).toEqual({ method: "Fetch.failRequest", params: { requestId: expect.any(String), errorReason: "BlockedByClient" } });
      }
    }
    expect(engine().requests).toHaveLength(0);
  });

  it.each([
    ["a peer key that is not z-base-32", "l".repeat(52), SERVICE, TAG],
    ["a short peer key", PEER.slice(1), SERVICE, TAG],
    ["a service id with a dot", PEER, "atlas.evil", TAG],
    ["an upper-case service id", PEER, "Atlas", TAG],
    ["a host injection", `${PEER}.${TAG}.invalid/@evil.example`, SERVICE, TAG],
    ["no chat tag", PEER, SERVICE, undefined],
    ["a short chat tag", PEER, SERVICE, TAG.slice(1)],
    ["a chat tag with a dot", PEER, SERVICE, `${TAG}.evil`],
    ["a chat tag outside z-base-32", PEER, SERVICE, "l".repeat(16)],
  ])("refuses %s before opening a tab", async (_, peer, service, tag) => {
    const reply = await send({ target: "background", type: "open-service", peerPubKeyZ32: peer, serviceId: service, tag, profile: "" });
    expect(reply).toEqual({ ok: false, error: "Invalid service" });
    expect(world.callsTo("tabs.create")).toEqual([]);
    expect(world.callsTo("debugger.attach")).toEqual([]);
  });

  it("closes the tab and forgets it when DevTools cannot attach", async () => {
    world.failDebuggerAttach = "Another debugger is already attached to the tab.";
    const reply = await send({ target: "background", type: "open-service", peerPubKeyZ32: PEER, serviceId: SERVICE, tag: TAG, profile: "" });
    expect(reply).toEqual({ ok: false, error: "Another debugger is already attached to the tab." });
    const [[tabId]] = world.callsTo("tabs.remove") as [[number]];
    expect(world.tabs.has(tabId)).toBe(false);
    await settle();
    expect(world.session.has(`viewer:${tabId}`)).toBe(false);
  });

  it("serves the tab's own origin from the peer, with method, path, headers and body", async () => {
    const tabId = await openViewer(world);
    engineControl().respond = async () => okResponse("<h1>atlas</h1>", 201, [["content-type", "text/html"]]);
    const answer = await pauseRequest(world, tabId, {
      url: `https://${SERVICE}.${PEER}.${TAG}.invalid/api/items?limit=5`,
      method: "POST",
      headers: { "Content-Type": "application/json" },
      postData: '{"name":"ç"}',
    }, "XHR");
    expect(answer.method).toBe("Fetch.fulfillRequest");
    expect(answer.params).toMatchObject({ responseCode: 201, responseHeaders: [{ name: "content-type", value: "text/html" }, { name: "content-security-policy", value: expect.any(String) }, { name: "permissions-policy", value: expect.stringContaining("geolocation=()") }] });
    expect(bodyText(answer.params)).toBe("<h1>atlas</h1>");

    const [request] = engine().requests;
    expect(request.peer).toBe(PEER);
    expect(request.service).toBe(SERVICE);
    expect(request.init).toMatchObject({ method: "POST", path: "/api/items?limit=5", headers: [["Content-Type", "application/json"]] });
    expect(new TextDecoder().decode(request.init.body!)).toBe('{"name":"ç"}');
    expect(request.init.maxResponseBytes).toBe(32 * 1024 * 1024);
  });

  it("serves every answer with Ghostly's connection policy after the contact's own; the error page loads and frames nothing", async () => {
    const policy = "default-src 'self' https: data: blob: 'unsafe-inline' 'unsafe-eval'; connect-src 'self'; form-action 'self'; sandbox allow-scripts allow-same-origin allow-forms";
    const policies = (params: Record<string, unknown>) =>
      (params.responseHeaders as { name: string; value: string }[]).filter(({ name }) => name.toLowerCase() === "content-security-policy").map(({ value }) => value);
    const tabId = await openViewer(world);
    const url = `https://${SERVICE}.${PEER}.${TAG}.invalid/`;

    engineControl().respond = async () => okResponse("<h1>atlas</h1>", 200, [["content-type", "text/html"]]);
    // A page also gets the guard's (viewerClipboard.test.ts), and a contact's policy that would refuse it its hash.
    expect(policies((await pauseRequest(world, tabId, { url }, "Document")).params)).toEqual([`${VIEWER_GUARD_CSP}, ${policy}`]);

    engineControl().respond = async () => okResponse("<h1>atlas</h1>", 200, [["content-type", "text/html"], ["Content-Security-Policy", "default-src * http: ws:"], ["content-security-policy", "img-src *"]]);
    expect(policies((await pauseRequest(world, tabId, { url }, "Document")).params)).toEqual([`default-src * http: ws: ${CLIPBOARD_GUARD_HASH}, img-src *, ${VIEWER_GUARD_CSP}, ${policy}`]);

    // The error page is one the clipboard guard never runs in, and the app can frame it and read its window by index as
    // it loads: it gets an origin of its own (an empty sandbox), and needs nothing but its own style.
    const own = "default-src 'none'; style-src 'unsafe-inline'; frame-src 'none'; form-action 'none'; base-uri 'none'; sandbox";
    const offline = await httpError("offline", "offline");
    engineControl().respond = async () => {
      throw offline;
    };
    expect(policies((await pauseRequest(world, tabId, { url })).params)).toEqual([own]);
    // The app can make it on purpose: a page it answers with a file to save.
    engineControl().respond = async () => okResponse("PK", 200, [["content-type", "application/zip"], ["content-disposition", "attachment"]]);
    const download = (await pauseRequest(world, tabId, { url: `${url}a.zip` }, "Document")).params;
    expect(download.responseHeaders).toContainEqual({ name: "x-ghostly-error", value: "download" });
    expect(policies(download)).toEqual([own]);
  });

  it("shows a page the contact's app answers as a file to save as the error page, not a download: the tab's own navigation has no sandbox", async () => {
    // The worker opens the app (`tabs.update`), and so do the person's reload and back: Chrome saves such an answer
    // with no question. Desktop and the web view save no file a contact's app sends either.
    const tabId = await openViewer(world);
    const url = `https://${SERVICE}.${PEER}.${TAG}.invalid/`;
    const page = async (headers: [string, string][], status = 200, resourceType = "Document") => {
      engineControl().respond = async () => okResponse("#!/bin/sh\n", status, headers);
      return (await pauseRequest(world, tabId, { url }, resourceType)).params;
    };
    const refused = (params: Record<string, unknown>) => {
      expect(params.responseCode).toBe(502);
      expect(params.responseHeaders).toContainEqual({ name: "x-ghostly-error", value: "download" });
      expect(params.responseHeaders).not.toContainEqual(expect.objectContaining({ name: expect.stringMatching(/^content-disposition$/i) }));
      expect(bodyText(params)).not.toContain("#!/bin/sh");
    };
    refused(await page([["Content-Type", "application/octet-stream"], ["Content-Disposition", 'attachment; filename="Ghostly-update.command"']]));
    refused(await page([["content-type", "text/html"], ["content-disposition", "ATTACHMENT"]]));
    refused(await page([["content-type", "text/html"], ["content-disposition", "x-other; filename=a.exe"]]));
    refused(await page([["content-type", "application/octet-stream"]]));
    refused(await page([["content-type", "application/x-sh"]]));
    refused(await page([["content-type", "text/html, application/zip"]]));
    refused(await page([["content-type", "text/html"], ["content-type", "application/zip"]]));
    refused(await page([]));
    refused(await page([["content-type", "application/octet-stream"]], 404));
    refused(await page([["content-type", "application/octet-stream"]], 302));

    // What a tab shows goes through as before, and so does a redirect: its target is asked for as a page too.
    const served = (params: Record<string, unknown>, status = 200) => {
      expect(params.responseCode).toBe(status);
      // An HTML page with the clipboard guard first (viewerClipboard.test.ts).
      expect(bodyText(params)).toMatch(/^(<script>[^]*<\/script>)?#!\/bin\/sh\n$/);
    };
    served(await page([["Content-Type", "text/html; charset=utf-8"]]));
    served(await page([["content-type", "text/plain"], ["content-disposition", "inline; filename=notes.txt"]]));
    served(await page([["content-type", "image/png"]]));
    served(await page([["content-type", "application/json"]]));
    served(await page([["location", "/f"]], 302), 302);
    served(await page([], 204), 204);
    // A script's fetch or a picture is no navigation: it saves nothing, whatever it says.
    served(await page([["content-type", "application/octet-stream"], ["content-disposition", "attachment"]], 200, "XHR"));
  });

  it("lets the app open no window of its own, the error page neither: one would be a tab on its origin, outliving the viewer and the lock", async () => {
    // A popup is no viewer: no DevTools on it, no binding, so no close (lock, profile switch, Hide my IP) reaches it.
    const sandboxes = (params: Record<string, unknown>) =>
      (params.responseHeaders as { name: string; value: string }[])
        .filter(({ name }) => name.toLowerCase() === "content-security-policy")
        .flatMap(({ value }) => value.split(/[,;]/).map((directive) => directive.trim().split(/\s+/)))
        .filter(([name]) => name === "sandbox")
        .map(([, ...flags]) => flags);
    const tabId = await openViewer(world);
    const url = `https://${SERVICE}.${PEER}.${TAG}.invalid/`;

    engineControl().respond = async () => okResponse("<h1>atlas</h1>", 200, [["content-type", "text/html"], ["content-security-policy", "sandbox allow-scripts allow-popups"]]);
    const served = sandboxes((await pauseRequest(world, tabId, { url })).params);
    const offline = await httpError("offline", "offline");
    engineControl().respond = async () => {
      throw offline;
    };
    const errorPage = sandboxes((await pauseRequest(world, tabId, { url })).params);

    // The contact's own sandbox may name allow-popups: Chrome takes the flags every policy allows, so Ghostly's decides.
    expect(served.at(-1)).toEqual(["allow-scripts", "allow-same-origin", "allow-forms"]);
    // The error page runs nothing and has an origin of its own: no flag at all.
    expect(errorPage).toEqual([[]]);
  });

  it("opens no tab while Hide my IP from contacts is on, and says why", async () => {
    // covers: settings.network.relay-only
    // The app could send the tab, or a frame of its own, to a server of the contact's: Chrome connects there before
    // any policy or DevTools refuses the page, and that server learns this device's address.
    const reply = await send({ target: "background", type: "open-service", peerPubKeyZ32: PEER, serviceId: SERVICE, tag: TAG, relayOnly: true });
    expect(reply).toEqual({ ok: false, error: "A contact's app does not open in the browser extension while Hide my IP from contacts is on" });
    expect(world.callsTo("tabs.create")).toEqual([]);
    expect(world.callsTo("debugger.attach")).toEqual([]);
    expect([...world.session.keys()].filter((key) => key.startsWith("viewer:"))).toEqual([]);
    // A page that says anything but true counts as off.
    const shown = await openViewer(world, PEER, SERVICE, OTHER_TAG, undefined, "yes");
    expect(world.tabs.get(shown)!.url).toBe(`https://${SERVICE}.${PEER}.${OTHER_TAG}.invalid/`);
  });

  describe("Hide my IP from contacts as the peer has it now, not as the page that asks believes", () => {
    // covers: settings.network.relay-only
    // A page whose port to the peer dropped keeps its copy of the setting while it reconnects (up to 30 s): it asks with
    // `relayOnly: false` after another tab turned the setting on, and the worker opens the tab.
    const url = `https://${SERVICE}.${PEER}.${TAG}.invalid/`;
    /** The contact's app, which sends whatever holds it to a server of the contact's once it runs. */
    const app = async () => okResponse("<script>location.href = 'https://contact.example/'</script>", 200, [["content-type", "text/html"]]);

    it("asks the contact for nothing and gives the tab only the refusal, in the profile's language", async () => {
      world.storage.set("ghostly_app_settings", JSON.stringify({ language: "ar" }));
      const { default: ar } = await import("../../ui/src/locales/ar/errors.json");
      // Arabic's chunk transformed once here, so the peer's own `loadLocale` is not slower than `pauseRequest` waits.
      await import("../../ui/src/locales/ar/index.ts");
      engineControl().settings = { relayOnly: true };
      engineControl().respond = app;
      const tabId = await openViewer(world, PEER, SERVICE, TAG, undefined, false);

      const answer = await pauseRequest(world, tabId, { url });
      expect(engine().requests).toEqual([]);
      expect(answer.method).toBe("Fetch.fulfillRequest");
      expect(answer.params).toMatchObject({ responseCode: 403 });
      expect(answer.params.responseHeaders).toContainEqual({ name: "x-ghostly-error", value: "relay-only" });
      const html = bodyText(answer.params);
      expect(html).toContain(ar.relayOnly.appInExtension);
      expect(html).toContain('<html lang="ar" dir="rtl">');
      expect(html).not.toContain("contact.example");
    });

    it("refuses the peer's http-request itself, whoever asks", async () => {
      engineControl().settings = { relayOnly: true };
      engineControl().respond = app;
      expect(await askPeer(world)).toMatchObject({ ok: false, code: "relay-only", status: 403, message: "A contact's app does not open in the browser extension while Hide my IP from contacts is on" });
      expect(engine().requests).toEqual([]);
    });

    it("serves the app as before while the setting is off, and again once it is turned off", async () => {
      engineControl().settings = { relayOnly: false };
      engineControl().respond = async () => okResponse("<h1>atlas</h1>", 200, [["content-type", "text/html"]]);
      const tabId = await openViewer(world, PEER, SERVICE, TAG, undefined, false);
      const served = await pauseRequest(world, tabId, { url });
      expect(served.params).toMatchObject({ responseCode: 200 });
      // After the page's guards (`PAGE_GUARDS`), as any page of an app.
      expect(bodyText(served.params)).toMatch(/<h1>atlas<\/h1>$/);

      engineControl().settings = { relayOnly: true };
      expect((await pauseRequest(world, tabId, { url })).params).toMatchObject({ responseCode: 403 });
      engineControl().settings = {};
      const again = await pauseRequest(world, tabId, { url });
      expect(again.params).toMatchObject({ responseCode: 200 });
      expect(engine().requests).toHaveLength(2);
    });
  });

  describe("an open still in progress when the pages close every viewer (Hide my IP turned on, the lock screen)", () => {
    const open = { target: "background", type: "open-service", peerPubKeyZ32: PEER, serviceId: SERVICE, tag: TAG, profile: "" };
    const close = { target: "background", type: "close-services" };

    /** No tab is left for the app, none was ever sent to its address, and nothing would serve it. */
    async function expectNoViewer() {
      await settle();
      expect([...world.tabs.values()]).toEqual([]);
      expect(world.callsTo("tabs.update")).toEqual([]);
      expect([...world.session.keys()].filter((key) => key.startsWith("viewer:"))).toEqual([]);
    }

    it("opens nothing when both come in the same tick", async () => {
      const opened = send(open);
      const closed = send(close);
      expect(await closed).toEqual({ ok: true });
      expect(await opened).toEqual({ ok: true });
      await expectNoViewer();
    });

    it("opens nothing when the close comes while the open waits on a peer that is starting", async () => {
      let ready!: () => void;
      endBootPeer(world);
      engineControl().ready = new Promise<void>((resolve) => (ready = resolve));
      const opened = send(open);
      await settle();
      expect(await send(close)).toEqual({ ok: true });
      ready();
      expect(await opened).toEqual({ ok: true });
      await expectNoViewer();
    });

    it("closes the tab it was making when the close comes right after the tab is created", async () => {
      const create = world.chrome.tabs.create.bind(world.chrome.tabs);
      let closed: Promise<unknown> | undefined;
      world.chrome.tabs.create = (async (props: { url: string }) => {
        const tab = await create(props);
        closed = send(close);
        return tab;
      }) as typeof world.chrome.tabs.create;
      expect(await send(open)).toEqual({ ok: true });
      expect(await closed).toEqual({ ok: true });
      await expectNoViewer();
    });

    it("a close before the open does not keep a later open from opening", async () => {
      expect(await send(close)).toEqual({ ok: true });
      const tabId = await openViewer(world);
      expect(world.tabs.get(tabId)!.url).toBe(`https://${SERVICE}.${PEER}.${TAG}.invalid/`);
    });
  });

  it("joins a body DevTools hands over in several pieces", async () => {
    const tabId = await openViewer(world);
    const b64 = (s: string) => Buffer.from(s).toString("base64");
    await pauseRequest(world, tabId, {
      url: `https://${SERVICE}.${PEER}.${TAG}.invalid/upload`,
      method: "PUT",
      // An empty piece comes as `bytes: ""` (an empty Blob in a FormData).
      postDataEntries: [{ bytes: b64("part one, ") }, { bytes: "" }, { bytes: b64("part two") }],
    });
    expect(new TextDecoder().decode(engine().requests[0].init.body!)).toBe("part one, part two");
  });

  it("sends the app no body cut short: a picked file or a stream DevTools does not hand over fails the request", async () => {
    // Chromium leaves `bytes` out of a body's piece it holds as a file or a stream (a FormData with a picked file,
    // an XHR sending one): what came was the form's text with an empty file, or no body at all, as if uploaded.
    const tabId = await openViewer(world);
    const b64 = (s: string) => Buffer.from(s).toString("base64");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const url = `https://${SERVICE}.${PEER}.${TAG}.invalid/upload`;
    for (const postDataEntries of [
      [{ bytes: b64('--b\r\nContent-Disposition: form-data; name="file"; filename="photo.jpg"\r\n\r\n') }, {}, { bytes: b64("\r\n--b--\r\n") }],
      [{}],
    ]) {
      const answer = await pauseRequest(world, tabId, { url, method: "POST", postDataEntries });
      expect(answer.method).toBe("Fetch.fulfillRequest");
      expect(answer.params).toMatchObject({ responseCode: 502 });
      // Why, and where the file does go: not a bare "The request failed." with nothing to do next.
      expect(bodyText(answer.params)).toContain(servicesEn.window.upload);
    }
    expect(engine().requests).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it("says why an upload failed in the words of the page that opened the tab, and its plain failure from an older page", async () => {
    const file = (tag: string) => ({ url: `https://${SERVICE}.${PEER}.${tag}.invalid/upload`, method: "POST", postDataEntries: [{}] });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const said = await pauseRequest(world, await openViewer(world, PEER, SERVICE, TAG, { lang: "ar", dir: "rtl", unreachable: "a", failed: "b", upload: "ملف" }), file(TAG));
    expect(bodyText(said.params)).toContain('<html lang="ar" dir="rtl">');
    expect(bodyText(said.params)).toContain("ملف");
    // A page from the build before: its own failure line, in its language.
    const older = await pauseRequest(world, await openViewer(world, PEER, SERVICE, OTHER_TAG, { lang: "ar", dir: "rtl", unreachable: "a", failed: "فشل" }), file(OTHER_TAG));
    expect(bodyText(older.params)).toContain("فشل");
  });

  it("refuses another contact's origin, another service, or anything else in the tab", async () => {
    const tabId = await openViewer(world);
    for (const url of [
      `https://${SERVICE}.${OTHER_PEER}.${TAG}.invalid/`,
      `https://notes.${PEER}.${TAG}.invalid/`,
      `https://${SERVICE}.${PEER}.${OTHER_TAG}.invalid/`,
      `https://${SERVICE}.${PEER}.invalid/`,
      `https://${SERVICE}.${PEER}.${TAG}.invalid:8443/`,
      `http://${SERVICE}.${PEER}.${TAG}.invalid/`,
      `https://x.${SERVICE}.${PEER}.${TAG}.invalid/`,
      "https://example.com/",
    ]) {
      const answer = await pauseRequest(world, tabId, { url });
      expect(answer, url).toEqual({ method: "Fetch.failRequest", params: { requestId: expect.any(String), errorReason: "BlockedByClient" } });
    }
    expect(engine().requests).toEqual([]);
  });

  it("sends no command to a tab it never bound, or one that was closed: it only lets go of it", async () => {
    const tabId = await openViewer(world);
    const before = world.callsTo("debugger.sendCommand").length;
    const url = `https://${SERVICE}.${PEER}.${TAG}.invalid/`;
    const paused = (tab: number) =>
      fire(world.chrome.debugger.onEvent, { tabId: tab }, "Fetch.requestPaused", { requestId: `r${tab}`, request: { url, method: "GET", headers: {} } });
    paused(9999);
    await world.chrome.tabs.remove(tabId);
    await settle();
    expect(world.session.has(`viewer:${tabId}`)).toBe(false);
    paused(tabId);
    await settle();
    expect(world.callsTo("debugger.sendCommand").slice(before)).toEqual([]);
    expect(world.callsTo("debugger.detach")).toEqual([[{ tabId: 9999 }], [{ tabId }]]);
    expect(engine().requests).toEqual([]);
  });

  it("does not let a peer's Set-Cookie widen its domain", async () => {
    const tabId = await openViewer(world);
    engineControl().respond = async () =>
      okResponse("", 200, [
        ["Set-Cookie", `sid=1; Domain=${PEER}.${TAG}.invalid; Path=/\nother=2; path=/; domain = .invalid; HttpOnly`],
        ["X-Domain", "Domain=kept"],
      ]);
    const answer = await pauseRequest(world, tabId, { url: `https://${SERVICE}.${PEER}.${TAG}.invalid/` });
    expect(answer.params.responseHeaders).toEqual([
      { name: "Set-Cookie", value: "sid=1; Path=/" },
      { name: "Set-Cookie", value: "other=2; path=/; HttpOnly" },
      { name: "X-Domain", value: "Domain=kept" },
      { name: "content-security-policy", value: expect.any(String) },
      { name: "permissions-policy", value: expect.stringContaining("camera=()") },
    ]);
  });

  it("drops a peer's header that could add headers of its own: CR, LF or NUL in the value, or a name that is no token", async () => {
    const tabId = await openViewer(world);
    engineControl().respond = async () =>
      okResponse("", 200, [
        ["Content-Type", "text/html"],
        ["X-Note", "a\r\nSet-Cookie: sid=evil; Domain=.invalid"],
        ["X-Line", "a\nb"],
        ["X-Return", "a\rb"],
        ["X-Nul", "a\u0000b"],
        ["Bad Name", "x"],
        ["X-Bad:Name", "x"],
        ["", "x"],
        ["X-Kept", "fine; really"],
      ]);
    const answer = await pauseRequest(world, tabId, { url: `https://${SERVICE}.${PEER}.${TAG}.invalid/` });
    expect(answer.params.responseHeaders).toEqual([
      { name: "Content-Type", value: "text/html" },
      { name: "X-Kept", value: "fine; really" },
      { name: "content-security-policy", value: expect.any(String) },
      { name: "permissions-policy", value: expect.stringContaining("camera=()") },
    ]);
  });

  it("answers 503 when the contact is gone and 502 otherwise, in the words and language of the page that opened the tab", async () => {
    const page = { lang: "ar", dir: "rtl", unreachable: "هذه الخدمة غير متاحة.", failed: 'فشل <img src=x onerror="alert(1)">' };
    const tabId = await openViewer(world, PEER, SERVICE, TAG, page);
    const url = `https://${SERVICE}.${PEER}.${TAG}.invalid/`;
    const offline = await httpError("offline", "offline");
    engineControl().respond = async () => {
      throw offline;
    };
    const gone = await pauseRequest(world, tabId, { url });
    expect(gone.params).toMatchObject({
      responseCode: 503,
      responseHeaders: expect.arrayContaining([{ name: "x-ghostly-error", value: "offline" }, { name: "cache-control", value: "no-store" }]),
    });
    expect(bodyText(gone.params)).toContain('<html lang="ar" dir="rtl">');
    expect(bodyText(gone.params)).toContain("هذه الخدمة غير متاحة.");
    expect(bodyText(gone.params)).not.toContain("not reachable");

    // The engine's English is for the console, not the page.
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    engineControl().respond = async () => {
      throw new Error("Request reset by peer");
    };
    const failed = await pauseRequest(world, tabId, { url });
    expect(failed.params).toMatchObject({ responseCode: 502 });
    expect(failed.params.responseHeaders).toContainEqual({ name: "x-ghostly-error", value: "error" });
    const html = bodyText(failed.params);
    expect(html).not.toContain("Request reset by peer");
    expect(html).not.toContain("<img");
    expect(html).toContain("فشل &#60;img src=x onerror=&#34;alert(1)&#34;&#62;");
    expect(warn).toHaveBeenCalledWith("Service request failed:", "error", "Request reset by peer");
  });

  it.each([
    ["no page", undefined],
    ["a language that is no tag", { lang: 'ar" onload="x', dir: "rtl", unreachable: "a", failed: "b" }],
    ["another direction", { lang: "ar", dir: "auto", unreachable: "a", failed: "b" }],
    ["a text that is not one", { lang: "ar", dir: "rtl", unreachable: 1, failed: "b" }],
    ["an empty text", { lang: "ar", dir: "rtl", unreachable: "a", failed: "" }],
    ["a text too long", { lang: "ar", dir: "rtl", unreachable: "a".repeat(501), failed: "b" }],
  ])("says it in English when the page sent %s", async (_, page) => {
    const tabId = await openViewer(world, PEER, SERVICE, TAG, page);
    const offline = await httpError("offline", "offline");
    engineControl().respond = async () => {
      throw offline;
    };
    const gone = await pauseRequest(world, tabId, { url: `https://${SERVICE}.${PEER}.${TAG}.invalid/` });
    expect(bodyText(gone.params)).toContain('<html lang="en" dir="ltr">');
    expect(bodyText(gone.params)).toContain("This service is not reachable. Services exist while their ghost is online.");
  });

  it("says in the profile's language and from this side why the contact's machine answered in place of their app", async () => {
    world.storage.set("ghostly_app_settings", JSON.stringify({ language: "ar" }));
    // The contact chose the app's name: it goes into the page escaped.
    engineControl().links = [{ peerPubKeyZ32: PEER, peerServices: [{ id: SERVICE, name: "<b>Atlas</b>" }] }];
    const tabId = await openViewer(world);
    const url = `https://${SERVICE}.${PEER}.${TAG}.invalid/`;
    const { default: ar } = await import("../../ui/src/locales/ar/services.json");
    // Arabic's chunk transformed once here, so the peer's own `loadLocale` is not slower than `pauseRequest` waits.
    await import("../../ui/src/locales/ar/index.ts");
    const named = (text: string) => text.replace("{{app}}", "⁨&#60;b&#62;Atlas&#60;/b&#62;⁩");

    // The contact's machine answered in place of their app, which is not running there (docs/PROTOCOL.md "Host errors").
    engineControl().respond = async () =>
      okResponse("The local service is not reachable.\n", 502, [["content-type", "text/plain; charset=utf-8"], ["x-ghostly-error", "unreachable"]]);
    const down = await pauseRequest(world, tabId, { url });
    expect(down.params).toMatchObject({ responseCode: 502 });
    expect(down.params.responseHeaders).toContainEqual({ name: "x-ghostly-error", value: "unreachable" });
    const downHtml = bodyText(down.params);
    expect(downHtml).toContain(named(ar.window.notAnswering));
    expect(downHtml).not.toContain("The local service");
    expect(downHtml).toContain('<html lang="ar" dir="rtl">');
  });

  it("names an app the contact took back as it was named when the tab opened, not by its id", async () => {
    const page = { lang: "en", dir: "ltr", unreachable: "a", failed: "b", app: "Atlas" };
    const tabId = await openViewer(world, PEER, SERVICE, TAG, page);
    // Taken back: the peer's state lists it no more, and their machine says so for it.
    engineControl().links = [{ peerPubKeyZ32: PEER, peerServices: [] }];
    engineControl().respond = async () =>
      okResponse("This peer does not share that service.\n", 404, [["content-type", "text/plain; charset=utf-8"], ["x-ghostly-error", "unknown-service"]]);
    const gone = await pauseRequest(world, tabId, { url: `https://${SERVICE}.${PEER}.${TAG}.invalid/` });
    expect(gone.params).toMatchObject({ responseCode: 404 });
    expect(bodyText(gone.params)).toContain(">⁨Atlas⁩ is no longer shared with you.<");
  });

  it("stops intercepting once the tab leaves the virtual origin, and only then", async () => {
    const tabId = await openViewer(world);
    const navigate = (frame: { url: string; parentId?: string }) =>
      fire(world.chrome.debugger.onEvent, { tabId }, "Page.frameNavigated", { frame });
    navigate({ url: "about:blank" });
    navigate({ url: `https://${SERVICE}.${PEER}.${TAG}.invalid/page` });
    navigate({ url: "https://example.com/", parentId: "frame-1" });
    await settle();
    expect(world.callsTo("debugger.detach")).toEqual([]);
    navigate({ url: "https://example.com/" });
    await settle();
    expect(world.callsTo("debugger.detach")).toEqual([[{ tabId }]]);
    // The tab is no viewer any more: coming back to the virtual origin is not served.
    expect(world.session.has(`viewer:${tabId}`)).toBe(false);
  });

  it("closes the tab when its page goes to a document of its own origin that is no viewer address", async () => {
    const tabId = await openViewer(world);
    // `location = URL.createObjectURL(blob)`: the app's code would go on running on its origin, out of every closer's reach.
    fire(world.chrome.debugger.onEvent, { tabId }, "Page.frameNavigated", {
      frame: { url: `blob:https://${SERVICE}.${PEER}.${TAG}.invalid/0b7e2f4c-5a1d-4e8b-9c3f-2d6a1b0e7f45` },
    });
    await settle();
    expect(world.tabs.has(tabId)).toBe(false);
    expect(world.session.has(`viewer:${tabId}`)).toBe(false);
    expect(world.callsTo("debugger.detach")).toEqual([[{ tabId }]]);
  });

  it("opens a link the app opens in a new window in a tab of the browser, on the person's tap only, as the web view and Desktop do", async () => {
    const tabId = await openViewer(world);
    // What Chromium sends for a `target="_blank"` click or a `window.open` the viewer's sandbox (no allow-popups) blocks.
    const windowOpen = (url: string, userGesture = true, tab = tabId) =>
      fire(world.chrome.debugger.onEvent, { tabId: tab }, "Page.windowOpen", { url, windowName: "_blank", windowFeatures: [], userGesture });
    const opened = () => world.callsTo("tabs.create").slice(1).map(([url]) => url);
    let now = Date.now();
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    try {
      windowOpen("https://example.org/doc?q=1");
      await settle();
      expect(opened()).toEqual(["https://example.org/doc?q=1"]);

      // None the app opens by itself, none to this machine or the local network, to an app's origin or that is no web page.
      now += 10_000;
      windowOpen("https://example.org/self", false);
      for (const url of ["http://localhost:8080/", "http://192.168.1.1/", "https://nas.local/", "http://router/", "http://[::1]/",
        "http://[2002:c0a8:101::1]/", "http://[2001:0:4136:e378:8000:63bf:3fff:fdd2]/", "http://[2::1]/", "http://[20::1]/",
        `https://${SERVICE}.${PEER}.${TAG}.invalid/other`, `https://${SERVICE}.${PEER}.${TAG}.invalid../other`, "javascript:alert(1)", "file:///etc/passwd", "chrome://settings", `https://example.org/${"a".repeat(4100)}`]) windowOpen(url);
      await settle();
      expect(opened()).toEqual(["https://example.org/doc?q=1"]);

      // One every 2 seconds at most.
      windowOpen("https://example.org/a");
      windowOpen("https://example.org/b");
      await settle();
      expect(opened()).toEqual(["https://example.org/doc?q=1", "https://example.org/a"]);

      // And none from a tab that is no viewer.
      now += 10_000;
      const bank = await world.chrome.tabs.create({ url: "https://bank.example/" });
      windowOpen("https://example.org/c", true, bank.id);
      await settle();
      expect(opened()).toEqual(["https://example.org/doc?q=1", "https://example.org/a", "https://bank.example/"]);
    } finally {
      clock.mockRestore();
    }
  });

  it("opens at most 20 links from one viewer tab", async () => {
    const tabId = await openViewer(world);
    let now = Date.now();
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    try {
      for (let i = 0; i < 25; i++) {
        now += 3_000;
        fire(world.chrome.debugger.onEvent, { tabId }, "Page.windowOpen", { url: `https://example.org/${i}`, windowName: "_blank", windowFeatures: [], userGesture: true });
        await settle();
      }
      expect(world.callsTo("tabs.create").slice(1)).toHaveLength(20);
    } finally {
      clock.mockRestore();
    }
  });

  /**
   * The device clock went back (an NTP step, a clock that ran ahead set right): the last link was dated after now, and
   * every link the tab opened was dropped for as long as the clock went back.
   */
  it("opens a link after the device clock went back, still 2 seconds apart", async () => {
    const tabId = await openViewer(world);
    const windowOpen = (url: string) =>
      fire(world.chrome.debugger.onEvent, { tabId }, "Page.windowOpen", { url, windowName: "_blank", windowFeatures: [], userGesture: true });
    const opened = () => world.callsTo("tabs.create").slice(1).map(([url]) => url);
    let now = Date.now();
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    try {
      windowOpen("https://example.org/a");
      await settle();
      now += 1_000;
      windowOpen("https://example.org/b");
      await settle();
      expect(opened()).toEqual(["https://example.org/a"]);

      now -= 60 * 60_000;
      now += 3_000;
      windowOpen("https://example.org/c");
      await settle();
      expect(opened()).toEqual(["https://example.org/a", "https://example.org/c"]);

      // Spaced from the link it opened after the step, as before it.
      now += 1_000;
      windowOpen("https://example.org/d");
      await settle();
      now += 2_000;
      windowOpen("https://example.org/e");
      await settle();
      expect(opened()).toEqual(["https://example.org/a", "https://example.org/c", "https://example.org/e"]);
    } finally {
      clock.mockRestore();
    }
  });

  it("forgets the tab when the debugger leaves it, as when the person cancels Chrome's debugging bar", async () => {
    const tabId = await openViewer(world);
    fire(world.chrome.debugger.onDetach, { tabId }, "canceled_by_user");
    await settle();
    expect(world.session.has(`viewer:${tabId}`)).toBe(false);
  });

  it("ignores debugger events that do not come from a tab", async () => {
    fire(world.chrome.debugger.onEvent, { extensionId: "x" }, "Fetch.requestPaused", {
      requestId: "1",
      request: { url: `https://${SERVICE}.${PEER}.${TAG}.invalid/`, method: "GET", headers: {} },
    });
    await settle();
    expect(world.callsTo("debugger.sendCommand")).toEqual([]);
  });
});

describe("the debugger stays on the tabs the worker opened", () => {
  const url = `https://${SERVICE}.${PEER}.${TAG}.invalid/`;

  it("attaches only to the tab it just created, whatever tab a page names", async () => {
    const bank = await world.chrome.tabs.create({ url: "https://bank.example/" });
    const reply = await send({ target: "background", type: "open-service", peerPubKeyZ32: PEER, serviceId: SERVICE, tag: TAG, profile: "", tabId: bank.id });
    expect(reply).toEqual({ ok: true });
    const viewer = [...world.tabs.values()].find((t) => t.url === url)!;
    expect(viewer.id).not.toBe(bank.id);
    expect(world.callsTo("debugger.attach")).toEqual([[{ tabId: viewer.id }, "1.3"]]);
    expect(world.callsTo("debugger.sendCommand").every(([target]) => (target as { tabId: number }).tabId === viewer.id)).toBe(true);
    expect(world.session.has(`viewer:${bank.id}`)).toBe(false);
  });

  it("sends no command to a tab it did not create, even one that pauses a request for a real service", async () => {
    await openViewer(world);
    const before = world.callsTo("debugger.sendCommand").length;
    const bank = await world.chrome.tabs.create({ url: "https://bank.example/" });
    fire(world.chrome.debugger.onEvent, { tabId: bank.id }, "Fetch.requestPaused", { requestId: "1", request: { url, method: "GET", headers: {} } });
    fire(world.chrome.debugger.onEvent, { tabId: bank.id }, "Page.frameNavigated", { frame: { url: "https://bank.example/" } });
    await settle();
    expect(world.callsTo("debugger.sendCommand").slice(before)).toEqual([]);
    // Letting go is the only thing it does there.
    expect(world.callsTo("debugger.detach").every(([target]) => (target as { tabId: number }).tabId === bank.id)).toBe(true);
    expect(world.session.has(`viewer:${bank.id}`)).toBe(false);
    expect(engine().requests).toEqual([]);
  });

  it("sends only the commands the viewer needs, and only to a viewer tab", async () => {
    const { devtools } = await world.load("background", () => import("../src/background.ts"));
    const tabId = await openViewer(world);
    const before = world.callsTo("debugger.sendCommand").length;
    for (const method of ["Runtime.evaluate", "Network.getCookies", "Page.navigate", "Input.dispatchKeyEvent", "Fetch.continueRequest"]) {
      await expect(devtools(tabId, method, {})).rejects.toThrow(`DevTools command not allowed: ${method}`);
    }
    const bank = await world.chrome.tabs.create({ url: "https://bank.example/" });
    await expect(devtools(bank.id!, "Fetch.failRequest", { requestId: "1", errorReason: "BlockedByClient" })).rejects.toThrow("Not a viewer tab");
    expect(world.callsTo("debugger.sendCommand").slice(before)).toEqual([]);
    await devtools(tabId, "Fetch.failRequest", { requestId: "1", errorReason: "BlockedByClient" });
    expect(world.callsTo("debugger.sendCommand").slice(before)).toHaveLength(1);
  });

  it.each([
    ["another extension", { id: "abcdefghijklmnopabcdefghijklmnop", url: "chrome-extension://abcdefghijklmnopabcdefghijklmnop/page.html" }],
    ["a web page", { url: "https://evil.example/" }],
    ["a web page claiming the extension's id", { id: "nbedaagicniejlmfcncndfjcejaidbcf", url: "https://evil.example/" }],
    ["a sender with no url", { id: "nbedaagicniejlmfcncndfjcejaidbcf" }],
  ])("does not hear %s", async (_, sender) => {
    // The peer the worker started as it loaded went away: a stranger's ensure-engine does not bring it back.
    world.endOffscreen();
    for (const message of [
      { target: "background", type: "open-service", peerPubKeyZ32: PEER, serviceId: SERVICE, tag: TAG },
      { target: "background", type: "open-payment-link", uri: "lightning:lnbc1" },
      { target: "background", type: "ensure-engine" },
    ]) {
      await expect(world.sendMessageFrom(sender, message)).rejects.toThrow("message port closed");
    }
    expect(world.callsTo("tabs.create")).toEqual([]);
    expect(world.callsTo("debugger.attach")).toEqual([]);
    expect(world.callsTo("offscreen.createDocument")).toHaveLength(1);
    expect(world.offscreenDocument).toBe(false);
  });
});

describe("the offscreen peer hears only the extension", () => {
  const strangers: [string, chrome.runtime.MessageSender][] = [
    ["another extension", { id: "abcdefghijklmnopabcdefghijklmnop", url: "chrome-extension://abcdefghijklmnopabcdefghijklmnop/page.html" }],
    ["a web page", { url: "https://evil.example/" }],
    ["a web page claiming the extension's id", { id: "nbedaagicniejlmfcncndfjcejaidbcf", url: "https://evil.example/" }],
    ["a sender with no url", { id: "nbedaagicniejlmfcncndfjcejaidbcf" }],
  ];

  it.each(strangers)("answers no message from %s", async (_, sender) => {
    await send({ target: "background", type: "ensure-engine" });
    const before = engine().shutdowns;
    expect(await askPeer(world, {}, sender)).toBeUndefined();
    for (const message of [
      { target: "engine", type: "ping" },
      { target: "engine", type: "stop" },
    ]) {
      await expect(world.sendMessageFrom(sender, message)).rejects.toThrow("message port closed");
    }
    await settle();
    expect(engine().requests).toEqual([]);
    expect(engine().shutdowns).toBe(before);
  });

  it.each(strangers)("closes a 'ui' port from %s without attaching it", async (_, sender) => {
    await send({ target: "background", type: "ensure-engine" });
    const port = world.connectFrom(sender, "ui");
    let closed = false;
    port.onDisconnect.addListener(() => (closed = true));
    port.postMessage({ id: 1, method: "exportIdentity", params: [] });
    await settle();
    expect(closed).toBe(true);
    expect(engine().attached).toEqual([]);
    expect(engine().handled).toEqual([]);
  });

  it("still hears the worker and the app's own pages", async () => {
    await send({ target: "background", type: "ensure-engine" });
    world.connectFrom({ id: world.chrome.runtime.id, url: world.chrome.runtime.getURL("app.html") }, "ui");
    expect(engine().attached).toHaveLength(1);
    const status = await world.sendMessageFrom({ id: world.chrome.runtime.id, url: world.chrome.runtime.getURL("background.js") }, { target: "engine", type: "ping" });
    expect(status).toMatchObject({ profile: expect.any(String) });
  });
});

describe("the toolbar button", () => {
  it("opens the app once, then brings that tab back", async () => {
    fire(world.chrome.action.onClicked);
    await settle();
    const appUrl = world.chrome.runtime.getURL("app.html");
    expect(world.callsTo("tabs.create")).toEqual([[appUrl]]);
    const [tab] = [...world.tabs.values()];
    // The person went on to a chat, and has a web page open beside it.
    tab.url = `${appUrl}#/chat/abc`;
    world.tabs.set(99, { id: 99, url: "https://example.org/", windowId: 2 });

    fire(world.chrome.action.onClicked);
    await settle();
    expect(world.callsTo("tabs.create")).toHaveLength(1);
    expect(world.callsTo("tabs.update")).toEqual([[tab.id, { active: true }]]);
    expect(world.callsTo("windows.update")).toEqual([[tab.windowId, { focused: true }]]);
  });

  it("opens one tab when pressed again before the first one opened, or as a first install opens it", async () => {
    // Pressed twice while the peer starts (nothing shows yet), and once more as the install opens the app.
    fire(world.chrome.action.onClicked);
    fire(world.chrome.action.onClicked);
    fire(world.chrome.runtime.onInstalled, { reason: "install" });
    await settle();
    expect(world.callsTo("tabs.create")).toEqual([[world.chrome.runtime.getURL("app.html")]]);
  });

  it("opens one tab on a double-click, though Chrome lists a new tab only once its page loads", async () => {
    await send({ target: "background", type: "ensure-engine" });
    // As in Chrome: the tab is there when `tabs.create` answers, its page (what the worker sees) some 25 ms later.
    const create = world.chrome.tabs.create.bind(world.chrome.tabs);
    world.chrome.tabs.create = (async (props: { url: string }) => {
      const tab = await create(props);
      const opened = world.tabs.get(tab.id!)!;
      world.tabs.delete(tab.id!);
      setTimeout(() => world.tabs.set(opened.id, opened), 25);
      return tab;
    }) as typeof world.chrome.tabs.create;
    fire(world.chrome.action.onClicked);
    await new Promise((resolve) => setTimeout(resolve, 5));
    fire(world.chrome.action.onClicked);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(world.callsTo("tabs.create")).toHaveLength(1);
    expect(world.callsTo("tabs.update")).toEqual([[expect.any(Number), { active: true }]]);
  });

  it("opens no second tab when pressed while an update opens again the pages Update and restart closed", async () => {
    const app = world.chrome.runtime.getURL("app.html");
    world.tabs.clear();
    world.local.set("ghostly_reopen_after_update", [`${app}#/chats`]);
    world.calls.length = 0;
    // As in Chrome: the tab is there when `tabs.create` answers, its page (what the worker sees) some 25 ms later.
    const create = world.chrome.tabs.create.bind(world.chrome.tabs);
    world.chrome.tabs.create = (async (props: { url: string }) => {
      const tab = await create(props);
      const opened = world.tabs.get(tab.id!)!;
      world.tabs.delete(tab.id!);
      setTimeout(() => world.tabs.set(opened.id, opened), 25);
      return tab;
    }) as typeof world.chrome.tabs.create;
    // The tab "Update and restart" closed is gone, so the person presses the toolbar button as the new version starts.
    fire(world.chrome.runtime.onInstalled, { reason: "update", previousVersion: "0.4.0" });
    fire(world.chrome.action.onClicked);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(world.callsTo("tabs.create")).toEqual([[`${app}#/chats`]]);
    expect(world.callsTo("tabs.update")).toEqual([[expect.any(Number), { active: true }]]);
  });

  it("opens the app even when the peer does not start, so the page can say why", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    try {
      // The document the worker made as it loaded went away, and the next one's script never listens.
      world.endOffscreen();
      world.onCreateDocument = async () => {};
      fire(world.chrome.action.onClicked);
      // The silent document is waited on, replaced once, and the new one waited on too, before the start gives up.
      await vi.advanceTimersByTimeAsync(2 * 100 * 50 + 1000);
      expect(world.callsTo("tabs.create")).toEqual([[world.chrome.runtime.getURL("app.html")]]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("the offscreen peer", () => {
  it("says goodbye to its peers when the page goes away", async () => {
    await send({ target: "background", type: "ensure-engine" });
    world.page.dispatchEvent(new Event("pagehide"));
    expect(engine().shutdowns).toBe(1);
  });

  it("answers an http-request only once it is ready, and reports a failure as a code", async () => {
    await send({ target: "background", type: "ensure-engine" });
    const tooLarge = await httpError("too-large", "Response too large");
    engineControl().respond = async () => {
      throw tooLarge;
    };
    expect(await askPeer(world)).toEqual({ ok: false, code: "too-large", message: "Response too large" });
    expect(engine().requests[0].init.body).toBeNull();
  });
});
