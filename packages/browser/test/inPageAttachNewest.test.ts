// covers: desktop.boot, chat.paired.storage
import { describe, expect, it, vi } from "vitest";
import type { MessageChanges } from "../src/shared/messageChanges";
import type { EngineEvent, RpcResponse } from "../src/shared/rpc";
import type { StoredMessage } from "../src/shared/types";

/**
 * The page of the web app and of the Desktop runs the engine itself (`createInPageHost`). At each start it got every
 * chat's whole history, opened or not: on the Desktop each one a `getMessages` of the SQLite store, sent back as JSON
 * over IPC (a chat of 20,000 messages: 9.9 MB, and the chat list took seconds more to show). It gets each chat's newest
 * page instead, as the extension's pages do, and a chat's whole history when the page asks for it (the chat opens).
 */
type Events = { onMessages(linkId: string, messages: StoredMessage[]): void; onMessageChanges(linkId: string, changes: MessageChanges): void };
const fake = vi.hoisted(() => ({
  nodes: [] as { events: Events }[],
  stored: new Map<string, StoredMessage[]>(),
  /** The whole-history reads (`getMessages`), by chat. */
  reads: [] as string[],
  /** The page reads (`messagePage`), by chat, and how many rows each asked for. */
  pages: [] as { linkId: string; limit?: number }[],
}));

vi.mock("../src/engine/node", () => ({
  GhostlyNode: class {
    groupsRead = Promise.resolve();
    constructor(public events: Events) { fake.nodes.push(this); }
    start() { return Promise.resolve(); }
    getState() { return { links: [...fake.stored.keys()].filter((id) => !id.startsWith("group:")).map((id) => ({ id })), groups: [] }; }
    async getMessages(linkId: string) {
      fake.reads.push(linkId);
      return fake.stored.get(linkId) ?? [];
    }
    async messagePage({ linkId, limit = 50 }: { linkId: string; limit?: number }) {
      fake.pages.push({ linkId, limit });
      const list = fake.stored.get(linkId) ?? [];
      return { messages: list.slice(-limit), more: list.length > limit };
    }
    deletedIdsOf() { return []; }
    setActiveLink() {}
    appsCloseAll() {}
    shutdown = async () => {};
  },
}));

const { createInPageHost } = await import("../src/inPageHost");
const { ATTACH_NEWEST } = await import("../src/shared/attach");

const LONG = 1_000;
const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
const row = (linkId: string, i: number): StoredMessage => ({ linkId, id: `${linkId}:${i}`, text: `message ${i}`, sender: i % 2 ? "peer" : "me", timestamp: 1_700_000_000_000 + i, via: "datalink" });
const history = (linkId: string, n: number) => Array.from({ length: n }, (_, i) => row(linkId, i));
const histories = (got: (EngineEvent | RpcResponse)[]) => got.filter((m) => m.kind === "messages" || m.kind === "message-changes");

async function startPage() {
  const host = createInPageHost({ version: "1.0.0", features: { shareLocalServices: false, openServices: false }, node: { platform: "web" } as never, requestLocalAccess: async () => false, openService: async () => {} });
  const got: (EngineEvent | RpcResponse)[] = [];
  const connection = await host.connect((m) => got.push(m as EngineEvent | RpcResponse), () => {});
  await flush();
  await flush();
  return { got, connection, events: fake.nodes.at(-1)!.events };
}

describe("the in-page host's start", () => {
  it("sends each chat its newest page, one page read per chat, and reads no chat's whole history", async () => {
    fake.stored.clear();
    fake.stored.set("long", history("long", LONG));
    fake.stored.set("short", history("short", 3));
    fake.reads = [];
    fake.pages = [];
    const { got } = await startPage();
    expect(ATTACH_NEWEST).toBeLessThan(LONG);
    expect(fake.reads).toEqual([]);
    expect(fake.pages).toEqual([{ linkId: "long", limit: ATTACH_NEWEST }, { linkId: "short", limit: ATTACH_NEWEST }]);
    expect(histories(got)).toEqual([
      { kind: "messages", linkId: "long", messages: fake.stored.get("long")!.slice(-ATTACH_NEWEST), more: true },
      // A chat that fits in its page is whole: nothing says older rows are left.
      { kind: "messages", linkId: "short", messages: fake.stored.get("short") },
    ]);
  });

  it("sends a chat's whole history when the page asks for it (the chat opens), and what changes on top of it", async () => {
    fake.stored.clear();
    fake.stored.set("long", history("long", LONG));
    const { got, connection, events } = await startPage();
    fake.reads = [];
    connection.send({ kind: "history", linkId: "long" });
    await flush();
    await flush();
    expect(fake.reads).toEqual(["long"]);
    expect(histories(got).at(-1)).toEqual({ kind: "messages", linkId: "long", messages: fake.stored.get("long") });
    events.onMessageChanges("long", { messages: [row("long", LONG)], deleted: [] });
    await flush();
    expect(histories(got).at(-1)).toEqual({ kind: "message-changes", linkId: "long", messages: [row("long", LONG)], deleted: [] });
    expect(fake.reads).toEqual(["long"]);
  });

  it("reads no group's history at its first message: the page reads a group when it shows it", async () => {
    const GROUP = "group:g1";
    fake.stored.clear();
    fake.stored.set(GROUP, history(GROUP, LONG));
    const { got, connection, events } = await startPage();
    fake.reads = [];
    fake.pages = [];
    events.onMessageChanges(GROUP, { messages: [row(GROUP, LONG)], deleted: [] });
    await flush();
    expect(fake.reads).toEqual([]);
    expect(fake.pages).toEqual([]);
    expect(histories(got)).toEqual([{ kind: "message-changes", linkId: GROUP, messages: [row(GROUP, LONG)], deleted: [] }]);
    connection.send({ kind: "history", linkId: GROUP });
    await flush();
    await flush();
    expect(fake.reads).toEqual([GROUP]);
    expect(histories(got).at(-1)).toEqual({ kind: "messages", linkId: GROUP, messages: fake.stored.get(GROUP) });
  });
});
