import "fake-indexeddb/auto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { APPS_CAPABILITY, canonicalJsonBytes, fromBase64Url } from "@ghostly/core";
import { APPS_ENABLED } from "../src/shared/features";
import { appsChat } from "./helpers/appsChat";
import { BUNDLE_URL, FakeNet, PUBLISHER, STORE_KEY, STORE_URL, bundle, keyOf, revocation, storeFiles } from "./appsSupport";
// covers: apps.chat.wire

/**
 * Mini-apps in the engine (WISP 1200 § In a chat: `apps/1`): the pages open an app in a paired chat by its reference,
 * talk to the same app on the contact's side through the engine's calls, and hear the contact's frames as `app-frame`
 * events. A real engine and its contact's link over a stand-in for Iroh, as reactions.test.ts does. Behind a flag
 * (`NodeOptions.apps`, by default `APPS_ENABLED`): off, nothing is offered and every call is refused.
 */

// The build's flag, off here whatever the constant says: a test that passes no `apps` reaches the default as dev ships it.
vi.mock("../src/shared/features", async (actual) => ({ ...await actual<typeof import("../src/shared/features")>(), APPS_ENABLED: false }));

// The curve is the real one; every key derived from a seed is noted, for the test that counts them.
const derivedFrom = vi.hoisted(() => [] as Uint8Array[]);
vi.mock("@noble/curves/ed25519.js", async (actual) => {
  const real = await actual<typeof import("@noble/curves/ed25519.js")>();
  const getPublicKey: typeof real.ed25519.getPublicKey = (seed, ...rest) => { derivedFrom.push(seed); return real.ed25519.getPublicKey(seed, ...rest); };
  return { ...real, ed25519: { ...real.ed25519, getPublicKey } };
});

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { for (const step of cleanup.splice(0).reverse()) await step(); });
const setup = (options?: Parameters<typeof appsChat>[1]) => appsChat(cleanup, options);
/**
 * What each `apps-checked` a page hears says of the stores: whether they changed too, so an open Apps page reads every
 * store's listings again only then, not after a change to an app alone.
 */
const storesTold = (server: Awaited<ReturnType<typeof setup>>["server"]) => {
  const said: (boolean | undefined)[] = [];
  server.attach({ post: message => { if (message.kind === "apps-checked") said.push(message.stores); } });
  return said;
};

describe("apps in the engine (apps/1)", () => {
  it("off: nothing is offered, every call is refused", async () => {
    // Off by the engine's option, so this holds whatever the build's APPS_ENABLED says.
    const { call, contact, id, ref, app, appEvents } = await setup({ apps: false });
    expect(contact.sessionOffers.peer).not.toContain(APPS_CAPABILITY);
    expect(contact.supportsApps).toBe(false);
    for (const [method, params] of [["appId", { linkId: id, ref }], ["appOpen", { linkId: id, ref, version: "1.0.0" }], ["appClose", { linkId: id, ref }], ["appSend", { linkId: id, ref, data: 1 }]] as const)
      await expect(call(method, params), method).rejects.toThrow("Apps do not run on this client");
    // What the contact says anyway is dropped.
    contact.openApp(app, "1.0.0");
    (contact as unknown as { channel: { send(data: string): void } }).channel.send(JSON.stringify({ t: "paired-app", a: app, o: "open", v: "1.0.0" }));
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(appEvents()).toEqual([]);
  });

  it("an engine that does not say follows the build's flag: off, nothing is offered and every call is refused", async () => {
    // No `apps` option, as the pages' and the server's engines are made: the default is APPS_ENABLED (mocked off).
    expect(APPS_ENABLED).toBe(false);
    const { call, contact, id, ref } = await setup();
    expect(contact.sessionOffers.peer).not.toContain(APPS_CAPABILITY);
    expect(contact.supportsApps).toBe(false);
    for (const [method, params] of [
      ["appId", { linkId: id, ref }], ["appOpen", { linkId: id, ref, version: "1.0.0" }], ["appList", undefined], ["appStoreList", undefined],
    ] as const)
      await expect(call(method, params), method).rejects.toThrow("Apps are unavailable in this release");
  });

  it("on: the page opens an app by its reference, the contact hears it under the same chat app id, and they talk", async () => {
    const { call, contact, contactGot, id, ref, app, appEvents } = await setup({ apps: true });
    await vi.waitFor(() => expect(contact.supportsApps).toBe(true));
    expect(await call("appId", { linkId: id, ref })).toEqual({ app });
    expect(await call("appOpen", { linkId: id, ref, version: "1.0.0" })).toEqual({ app });
    await vi.waitFor(() => expect(contactGot).toEqual([{ app, o: "open", v: "1.0.0" }]));
    // The contact has not opened it yet.
    expect(await call("appSend", { linkId: id, ref, data: { move: "e2e4" } })).toEqual({ error: "peer-closed" });
    contact.openApp(app, "1.0.1");
    await vi.waitFor(() => expect(appEvents().map(e => [e.linkId, e.event])).toEqual([[id, { app, o: "open", v: "1.0.1" }]]));
    expect(await call("appSend", { linkId: id, ref, data: { move: "e2e4" } })).toEqual({ error: null });
    await vi.waitFor(() => expect(contactGot.at(-1)).toEqual({ app, d: { move: "e2e4" } }));
    expect(contact.sendAppData(app, { move: "e7e5" })).toBeNull();
    await vi.waitFor(() => expect(appEvents().at(-1)?.event).toEqual({ app, d: { move: "e7e5" } }));
    expect(await call("appSend", { linkId: id, ref, data: "x".repeat(32 * 1024) })).toEqual({ error: "too-large" });
    await call("appClose", { linkId: id, ref });
    await vi.waitFor(() => expect(contactGot.at(-1)).toEqual({ app, o: "close" }));
    expect(await call("appSend", { linkId: id, ref, data: 1 })).toEqual({ error: "not-open" });
  });

  it("on: an app's frames name it without deriving the chat's participation key again", async () => {
    const { call, contact, contactGot, id, ref, app, seed } = await setup({ apps: true });
    await vi.waitFor(() => expect(contact.supportsApps).toBe(true));
    await call("appOpen", { linkId: id, ref, version: "1.0.0" });
    contact.openApp(app, "1.0.0");
    await vi.waitFor(() => expect(contactGot).toEqual([{ app, o: "open", v: "1.0.0" }]));
    // Every derivation of this chat's own key from its seed, whoever asks.
    const mine = fromBase64Url(seed);
    derivedFrom.length = 0;
    // Under a second of frames at the pace an app may send (`APP_SEND_LIMIT`), and the id asked for beside them.
    for (let i = 0; i < 40; i++) expect(await call("appSend", { linkId: id, ref, data: { tick: i } })).toEqual({ error: null });
    expect(await call("appId", { linkId: id, ref })).toEqual({ app });
    expect(derivedFrom.filter((from) => from.length === mine.length && from.every((b, i) => b === mine[i]))).toHaveLength(0);
    // The contact heard every frame under the id it works out itself.
    await vi.waitFor(() => expect(contactGot.at(-1)).toEqual({ app, d: { tick: 39 } }));
  });

  it("on: refuses what is not an app reference, a version, or a paired chat", async () => {
    const { call, id, ref } = await setup({ apps: true });
    await expect(call("appOpen", { linkId: id, ref: "chess", version: "1.0.0" })).rejects.toThrow("Not an app reference");
    await expect(call("appOpen", { linkId: id, ref, version: "1.0" })).rejects.toThrow("Not an app version");
    await expect(call("appOpen", { linkId: "nope", ref, version: "1.0.0" })).rejects.toThrow("No such chat");
  });

  it("on: a chat stopped on a key change opens no app with the contact, now or once it comes back", async () => {
    const { server, call, contact, contactGot, id, ref } = await setup({ apps: true });
    await vi.waitFor(() => expect(contact.supportsApps).toBe(true));
    server.node["links"].get(id)!.pairing = { status: "error", keyMismatch: true, error: "This chat stopped: your contact's key changed." } as never;
    await expect(call("appOpen", { linkId: id, ref, version: "1.0.0" })).rejects.toThrow("This chat stopped: your contact's key changed.");
    expect(await call("appIsOpen", { linkId: id, ref })).toBe(false);
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(contactGot).toEqual([]);
  });

  it("on: the contact's app without apps/1 (an older app) gets no frame, and a send says so", async () => {
    const { call, contact, contactGot, id, ref } = await setup({ apps: true, contactApps: false });
    expect(contact.sessionOffers.peer).toContain(APPS_CAPABILITY);
    await call("appOpen", { linkId: id, ref, version: "1.0.0" });
    expect(await call("appSend", { linkId: id, ref, data: 1 })).toEqual({ error: "peer-closed" });
    await call("appClose", { linkId: id, ref });
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(contactGot).toEqual([]);
  });

  it("on: an app closed while its open still reads the store stays closed, for the contact and here", async () => {
    const { call, contact, contactGot, id, ref } = await setup({ apps: true });
    await vi.waitFor(() => expect(contact.supportsApps).toBe(true));
    // The page's calls run side by side: the close is handled before the open's store read is back.
    await Promise.all([call("appOpen", { linkId: id, ref, version: "1.0.0" }), call("appClose", { linkId: id, ref })]);
    await new Promise(resolve => setTimeout(resolve, 200));
    expect(contactGot).toEqual([]);
    expect(await call("appSend", { linkId: id, ref, data: 1 })).toEqual({ error: "not-open" });
    // Opened again afterwards, it opens.
    await call("appOpen", { linkId: id, ref, version: "1.0.0" });
    await vi.waitFor(() => expect(contactGot).toHaveLength(1));
  });

  it("on: says whether an app is open on this side in a chat, as its opens and closes left it", async () => {
    const { server, call, id, ref } = await setup({ apps: true });
    const isOpen = () => server.node.appIsOpen({ linkId: id, ref });
    expect(isOpen()).toBe(false);
    await call("appOpen", { linkId: id, ref, version: "1.0.0" });
    expect(isOpen()).toBe(true);
    await call("appOpen", { linkId: id, ref, version: "1.0.1" });
    expect(isOpen()).toBe(true);
    await call("appClose", { linkId: id, ref });
    expect(isOpen()).toBe(false);
    expect(() => server.node.appIsOpen({ linkId: "nope", ref })).toThrow("No such chat");
  });

  it("on: when the last page goes, its apps close and the contact hears it", async () => {
    const { server, page, call, contact, contactGot, id, ref, app } = await setup({ apps: true });
    await vi.waitFor(() => expect(contact.supportsApps).toBe(true));
    await call("appOpen", { linkId: id, ref, version: "1.0.0" });
    await vi.waitFor(() => expect(contactGot).toEqual([{ app, o: "open", v: "1.0.0" }]));
    server.detach(page);
    await vi.waitFor(() => expect(contactGot.at(-1)).toEqual({ app, o: "close" }));
  });

  it("on: an app uninstalled while it runs is closed for the contact, its frames are refused, and the pages are told", async () => {
    const net = new FakeNet();
    const v1 = await bundle();
    net.put(BUNDLE_URL, v1.bytes);
    const { call, contact, contactGot, id, ref, app, page, server } = await setup({ apps: true, appFetch: net.fetch, ref: `${keyOf(PUBLISHER)}/chess` });
    await vi.waitFor(() => expect(contact.supportsApps).toBe(true));
    await call("appPreview", { url: BUNDLE_URL });
    await call("appInstall", { digest: v1.digest, grant: ["chat"] });
    await call("appEntry", { ref });
    await call("appOpen", { linkId: id, ref, version: "1.0.1" });
    contact.openApp(app, "1.0.1");
    await vi.waitFor(() => expect(contactGot).toEqual([{ app, o: "open", v: "1.0.1" }]));
    expect(await call("appSend", { linkId: id, ref, data: 1 })).toEqual({ error: null });
    // Another page too: it may be the one the app runs in.
    const told: string[] = [];
    server.attach({ post: message => { if (message.kind !== "response") told.push(message.kind); } });
    const stores = storesTold(server);
    const post = vi.spyOn(page, "post");
    await call("appUninstall", { ref });
    expect(post.mock.calls.map(([message]) => message.kind)).toContain("apps-checked");
    expect(told).toContain("apps-checked");
    expect(stores).toEqual([false]);
    await vi.waitFor(() => expect(contactGot.at(-1)).toEqual({ app, o: "close" }));
    // The frame the page has not closed yet says nothing more, and cannot open it again.
    expect(await call("appSend", { linkId: id, ref, data: 2 })).toEqual({ error: "not-open" });
    await expect(call("appOpen", { linkId: id, ref, version: "1.0.1" })).rejects.toThrow(/^not-installed: /);
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(contactGot.at(-1)).toEqual({ app, o: "close" });
  });

  it("on: an install is told to the pages, so another tab's Apps page and cards show it installed", async () => {
    const net = new FakeNet();
    const v1 = await bundle({ sources: [BUNDLE_URL] });
    net.put(BUNDLE_URL, v1.bytes);
    const { call, server } = await setup({ apps: true, appFetch: net.fetch, ref: `${keyOf(PUBLISHER)}/chess` });
    const told: string[] = [];
    server.attach({ post: message => { if (message.kind !== "response") told.push(message.kind); } });
    const stores = storesTold(server);
    await call("appPreview", { url: BUNDLE_URL });
    expect(told).not.toContain("apps-checked");
    await call("appInstall", { digest: v1.digest, grant: ["chat"] });
    expect(told).toContain("apps-checked");
    expect(stores).toEqual([false]);
  });

  it("on: a waiting update installed is told to the pages, so another tab's screen drops its Update", async () => {
    const net = new FakeNet();
    const v1 = await bundle({ sources: [BUNDLE_URL] });
    net.put(BUNDLE_URL, v1.bytes);
    const { call, ref, server } = await setup({ apps: true, appFetch: net.fetch, ref: `${keyOf(PUBLISHER)}/chess` });
    await call("appPreview", { url: BUNDLE_URL });
    await call("appInstall", { digest: v1.digest, grant: ["chat"] });
    net.put(BUNDLE_URL, (await bundle({ sequence: 2, permissions: ["chat", "name"], sources: [BUNDLE_URL] })).bytes);
    const stores = storesTold(server);
    expect((await call("appCheckUpdates", {}))[0]!.outcome).toBe("ask");
    // The check read every store again.
    expect(stores.at(-1)).toBe(true);
    const told: string[] = [];
    server.attach({ post: message => { if (message.kind !== "response") told.push(message.kind); } });
    expect(await call("appUpdateAccept", { ref, sequence: 2, added: ["name"] })).toMatchObject({ sequence: 2 });
    expect(told).toContain("apps-checked");
    expect(stores.at(-1)).toBe(false);
  });

  it("on: a waiting update Accept refuses and drops is told to the pages too, so another tab's screen drops its Update", async () => {
    // An app of its own, apart from the one the test above left installed.
    const repo = "https://raw.githubusercontent.com/ana/go/HEAD";
    const net = new FakeNet();
    const v1 = await bundle({ name: "go", sources: [`${repo}/app.ghostlyapp`] });
    net.put(`${repo}/app.ghostlyapp`, v1.bytes);
    const { call, ref, server } = await setup({ apps: true, appFetch: net.fetch, ref: `${keyOf(PUBLISHER)}/go` });
    await call("appPreview", { url: `${repo}/app.ghostlyapp` });
    await call("appInstall", { digest: v1.digest, grant: ["chat"] });
    const v2 = await bundle({ name: "go", sequence: 2, permissions: ["chat", "name"], sources: [`${repo}/app.ghostlyapp`] });
    net.put(`${repo}/app.ghostlyapp`, v2.bytes);
    expect((await call("appCheckUpdates", {})).find((r) => r.ref === ref)!.outcome).toBe("ask");
    // Its publisher revokes it after the check found it: Accept reads that, refuses it, and it waits no more.
    net.put(`${repo}/ghostly-revoke.json`, canonicalJsonBytes([await revocation(ref, [v2.digest])]));
    const told: string[] = [];
    server.attach({ post: message => { if (message.kind !== "response") told.push(message.kind); } });
    await expect(call("appUpdateAccept", { ref, sequence: 2, added: ["name"] })).rejects.toThrow(/^revoked/);
    expect((await call("appList", undefined)).find((a) => a.ref === ref)!.pending).toBeUndefined();
    expect(told).toContain("apps-checked");
  });

  it("on: a store added, read again or removed is told to the pages, so another tab's Apps page reads its stores again", async () => {
    const net = new FakeNet();
    await net.putStore(await storeFiles());
    const { call, server } = await setup({ apps: true, appFetch: net.fetch });
    const told: string[] = [];
    server.attach({ post: message => { if (message.kind !== "response") told.push(message.kind); } });
    const stores = storesTold(server);
    const key = keyOf(STORE_KEY);
    await call("appStoreAdd", { url: STORE_URL });
    expect(told.filter((kind) => kind === "apps-checked")).toHaveLength(1);
    await call("appStoreRefresh", { key });
    expect(told.filter((kind) => kind === "apps-checked")).toHaveLength(2);
    await call("appStoreRemove", { key });
    expect(told.filter((kind) => kind === "apps-checked")).toHaveLength(3);
    expect(stores).toEqual([true, true, true]);
    // A refused Add changed nothing, and tells nothing.
    await expect(call("appStoreAdd", { url: "https://raw.githubusercontent.com/nobody/none/HEAD/ghostly-store.json" })).rejects.toThrow();
    expect(told.filter((kind) => kind === "apps-checked")).toHaveLength(3);
  });

  it("on: an app opened while the chat is offline says open once the session is live", async () => {
    const offline: unknown[] = [];
    const { contactGot, app } = await setup({ apps: true, beforeLive: async (call, linkId, ref) => {
      await call("appOpen", { linkId, ref, version: "1.0.0" });
      offline.push(await call("appSend", { linkId, ref, data: 1 }));
    } });
    // Nothing was kept to send later: only the open goes.
    expect(offline).toEqual([{ error: "offline" }]);
    await vi.waitFor(() => expect(contactGot).toEqual([{ app, o: "open", v: "1.0.0" }]));
  });
});
