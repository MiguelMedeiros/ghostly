// covers: extension.engine
import "fake-indexeddb/auto";
import { afterEach, expect, it, vi } from "vitest";
import { createIdentity } from "@ghostly/core";
import { EngineServer } from "../src/engine/server";
import { TransportOps } from "../src/engine/transportOps";
import { db } from "../src/engine/db";
import type { EngineEvent, RpcResponse } from "../src/shared/rpc";
import type { EngineState, StoredLink } from "../src/shared/types";

/**
 * The extension's page connects once the peer's chats are restored (`GhostlyNode.restored`), not once every link
 * started: `startLinks` paces them, seconds at hundreds of chats, and a page that connected after the peer started
 * again heard nothing that long. Attached with `restored`, it gets the state, each chat's newest page and the mark then;
 * what it asks of the engine waits for the start as before; a start that fails after that still reaches it.
 */

const fixture = { publish: async () => {}, resolve: async () => null, describe: () => ({ protocol: "fixture", relays: [] }) };
let running: EngineServer | undefined;
afterEach(async () => { await running?.stop().catch(() => {}); running = undefined; vi.restoreAllMocks(); });

function chat(id: string): StoredLink {
  return { id, profile: "paired-chat/1", createdAt: 1, seedB64: createIdentity().seedB64, encKeyB64: createIdentity().seedB64,
    peerPubKeyZ32: createIdentity().pubKeyZ32, participationSeed: createIdentity().seedB64, pairedPeerKey: createIdentity().pubKeyZ32 };
}

/** An engine over these chats (one message each) whose start holds its links until `letGo`, or fails there (`fail`). */
async function startHeld(ids: string[]) {
  await db.putSettings({ online: false, nick: "", relays: [], iceServers: [], mints: [], mintsInitialized: true });
  for (const id of ids) {
    await db.putLink(chat(id));
    await db.putMessage({ linkId: id, id: `m-${id}`, text: "hi", sender: "peer", timestamp: 1000, via: "datalink" });
  }
  let letGo!: () => void, fail!: (error: Error) => void;
  const links = new Promise<void>((resolve, reject) => { letGo = resolve; fail = reject; });
  links.catch(() => {});
  const startLinks = TransportOps.prototype.startLinks;
  vi.spyOn(TransportOps.prototype, "startLinks").mockImplementation(async function (this: TransportOps, ...args) {
    await links;
    return startLinks.apply(this, args);
  });
  const server = (running = new EngineServer({ transport: fixture as never, automaticWallets: false, nativeTransports: {} }));
  let over = false;
  server.ready.then(() => { over = true; }, () => { over = true; });
  return { server, letGo, fail, over: () => over };
}

function listener() {
  const heard: (EngineEvent | RpcResponse)[] = [];
  return { heard, client: { post: (message: EngineEvent | RpcResponse) => { heard.push(message); } } };
}

const states = (heard: (EngineEvent | RpcResponse)[]) => heard.flatMap((m) => (m.kind === "state" ? [m.state as EngineState] : []));

it("a page attached as the chats are restored gets them while the links still start; what it asks waits for the start", async () => {
  const { server, letGo, over } = await startHeld(["chat-r1", "chat-r2"]);
  await server.node.restored;
  const page = listener(), web = listener();
  server.attach(page.client, undefined, { newest: 400, marks: true, restored: true });
  server.attach(web.client, undefined, { newest: 400, marks: true });

  await vi.waitFor(() => expect(page.heard.some((m) => m.kind === "mark")).toBe(true));
  expect(over()).toBe(false);
  // Its first word is the state, and that state lists every restored chat (not the groups-only one of earlier).
  expect(page.heard[0].kind).toBe("state");
  expect(states(page.heard)[0].links.map((link) => link.id)).toEqual(expect.arrayContaining(["chat-r1", "chat-r2"]));
  expect(page.heard.flatMap((m) => (m.kind === "messages" ? [m.linkId] : []))).toEqual(expect.arrayContaining(["chat-r1", "chat-r2"]));
  // Without `restored` (the web app's page, the CLI), the snapshot waits for the start as before: that client hears only
  // what the engine tells every client meanwhile.
  expect(web.heard.filter((m) => m.kind === "mark" || m.kind === "messages")).toEqual([]);

  // A call made now is taken, and answered once the start is over.
  const call = server.handle(page.client, { kind: "request", id: 1, method: "getSettings", params: undefined } as never);
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(page.heard.some((m) => m.kind === "response")).toBe(false);
  const statesBefore = states(page.heard).length;
  letGo();
  await call;
  await server.ready;
  expect(page.heard.find((m) => m.kind === "response")).toMatchObject({ id: 1, result: expect.objectContaining({ online: false }) });
  // The state the start ends with reaches it too, and the other client gets its snapshot now.
  await vi.waitFor(() => expect(states(page.heard).length).toBeGreaterThan(statesBefore));
  await vi.waitFor(() => expect(web.heard.some((m) => m.kind === "mark")).toBe(true));
  expect(page.heard.some((m) => m.kind === "start-failed")).toBe(false);
}, 30_000);

it("a start that fails once the chats were restored reaches the page attached then, once; a page attached later hears only that", async () => {
  const { server, fail } = await startHeld(["chat-f1"]);
  await server.node.restored;
  const page = listener();
  server.attach(page.client, undefined, { newest: 400, marks: true, restored: true });
  await vi.waitFor(() => expect(page.heard.some((m) => m.kind === "mark")).toBe(true));
  expect(states(page.heard)[0].links.map((link) => link.id)).toContain("chat-f1");

  fail(new Error("The links did not start"));
  await expect(server.ready).rejects.toThrow("The links did not start");
  await vi.waitFor(() => expect(page.heard.filter((m) => m.kind === "start-failed")).toHaveLength(1));
  expect(page.heard.at(-1)).toMatchObject({ kind: "start-failed", failure: { reason: "failed", detail: "The links did not start" } });

  const late = listener();
  server.attach(late.client, undefined, { newest: 400, marks: true, restored: true });
  await vi.waitFor(() => expect(late.heard).toHaveLength(1));
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(late.heard).toEqual([page.heard.at(-1)]);
  expect(page.heard.filter((m) => m.kind === "start-failed")).toHaveLength(1);
}, 30_000);
