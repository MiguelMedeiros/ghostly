// covers: groups.mentions.notify, groups.edit, app.attention.sounds
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GroupEdit, WireEdit } from "@ghostly/core";
import { EngineServer } from "../src/engine/server";
import { db } from "../src/engine/db";
import type { EditBuffer } from "../src/engine/edits";
import type { GroupEditsHost } from "../src/engine/groupEdits";
import { STORES, transact } from "../src/shared/idb";
import type { AttentionEvent, EngineEvent, RpcResponse } from "../src/shared/rpc";
import type { StoredMessage } from "../src/shared/types";

/**
 * A message whose edit came before it is stored with that edit, and it rings and notifies as it stands then. Its
 * sound and notice went by the message as it came: a mention its author took out still rang through a muted group's
 * "still notify me when I'm mentioned", and the page asked what to show read the old text.
 */
const fixture = { publish: async () => {}, resolve: async () => null, describe: () => ({ protocol: "fixture", relays: [] }) };
const servers: EngineServer[] = [];
let now = 0;

const ME = "me-key", ANA = "ana-key", BOB = "bob-key";
const GROUP_ID = "g1", GROUP = `group:${GROUP_ID}`, CHAT = "chat-1";
const NAMES_ME = [{ k: ME, o: 0, l: 3 }];

interface Heard { event: AttentionEvent; row: Promise<StoredMessage | undefined> }

async function started(members: string[] = [ANA, BOB]) {
  const server = new EngineServer({ automaticWallets: false, transport: fixture });
  servers.push(server);
  await server.ready;
  const heard: Heard[] = [];
  // The row as the page reads it when the event comes: read at once, so a write after it is not seen.
  server.attach({ post(event: EngineEvent | RpcResponse) {
    if (event.kind !== "attention" || event.event.type !== "message") return;
    const { linkId } = event.event, id = event.event.id.slice(`message:${linkId}:`.length);
    heard.push({ event: event.event, row: db.getMessage(linkId!, id) });
  } });
  const node = server.node as unknown as {
    storeMessage(m: StoredMessage): Promise<unknown>;
    groupEdits: { receive(groupId: string, sender: string, edit: GroupEdit): Promise<string>; host: GroupEditsHost; buffer: EditBuffer<GroupEdit & { sender: string }> };
    chatOps: { editBuffer: EditBuffer };
  };
  // This device is in the group with Ana and Bob.
  const inGroup = { members: new Set(members) };
  node.groupEdits.host.membership = groupId => groupId === GROUP_ID ? { me: ME, members: inGroup.members, community: true } : undefined;
  return { node, heard, inGroup };
}

const anas = (n: number, text: string, extra: Partial<StoredMessage> = {}): StoredMessage =>
  ({ linkId: GROUP, id: `${ANA}:1:${n}`, text, sender: "peer", member: ANA, timestamp: now, via: "datalink", ...extra });
const editOf = (n: number, text: string, names = false): GroupEdit => ({ id: `${ANA}:1:${n}`, e: 1, ts: now, m: text, ...(names && { k: NAMES_ME }) });

beforeEach(async () => {
  now = Date.UTC(2026, 10, 30, 12, 0);
  vi.spyOn(Date, "now").mockImplementation(() => now);
  await db.putSettings({ online: true, nick: "", relays: [], iceServers: [], mints: [], mintsInitialized: true });
  await transact([STORES.links, STORES.messages, STORES.groups], (s) => { for (const n of [STORES.links, STORES.messages, STORES.groups]) s[n].clear(); });
});
afterEach(async () => {
  for (const server of servers.splice(0)) await server.node.shutdown();
  vi.restoreAllMocks();
});

describe("a group message whose edit came first", () => {
  it("rings as the edit left it: a mention taken out is no mention, and the page reads the edited text", async () => {
    const { node, heard } = await started();
    now += 1_000;
    expect(await node.groupEdits.receive(GROUP_ID, ANA, editOf(1, "never mind"))).toBe("waiting");
    await node.storeMessage(anas(1, "@me look", { mentioned: true, mentions: NAMES_ME }));
    expect(heard).toHaveLength(1);
    expect(heard[0].event.mention).toBeUndefined();
    expect(await heard[0].row).toMatchObject({ text: "never mind", edit: { seq: 1 } });
    expect((await heard[0].row)?.mentioned).toBeUndefined();
  });

  it("a mention the edit put in is no new mention, as it sets no \"@\"; one it kept still is", async () => {
    const { node, heard } = await started();
    now += 1_000;
    await node.groupEdits.receive(GROUP_ID, ANA, editOf(2, "@me now", true));
    await node.storeMessage(anas(2, "hello"));
    expect(heard[0].event.mention).toBeUndefined();
    expect(await heard[0].row).toMatchObject({ text: "@me now", mentioned: true, mentionedByEdit: true });
    now += 1_000;
    await node.groupEdits.receive(GROUP_ID, ANA, editOf(3, "@me still", true));
    await node.storeMessage(anas(3, "@me first", { mentioned: true, mentions: NAMES_ME }));
    expect(heard[1].event.mention).toBe(true);
    expect(await heard[1].row).toMatchObject({ text: "@me still", mentioned: true });
    expect((await heard[1].row)?.mentionedByEdit).toBeUndefined();
  });

  it("with no edit before it, rings as it came", async () => {
    const { node, heard } = await started();
    now += 1_000;
    await node.storeMessage(anas(4, "@me plain", { mentioned: true, mentions: NAMES_ME }));
    expect(heard).toHaveLength(1);
    expect(heard[0].event.mention).toBe(true);
    expect(await heard[0].row).toMatchObject({ text: "@me plain", mentioned: true });
  });

  it("an edit not of its author, or of one out of the group by then, changes neither the row nor its ring", async () => {
    const { node, heard, inGroup } = await started();
    now += 1_000;
    // Bob's, held for Ana's message (the engine takes a member's edit of its own messages only).
    node.groupEdits.buffer.hold(GROUP, { ...editOf(5, "forged"), sender: BOB });
    await node.storeMessage(anas(5, "@me real", { mentioned: true, mentions: NAMES_ME }));
    expect(heard[0].event.mention).toBe(true);
    expect(await heard[0].row).toMatchObject({ text: "@me real", mentioned: true });
    expect((await heard[0].row)?.edit).toBeUndefined();
    // Ana's own, held while she was in the group, and she left before her message came.
    now += 1_000;
    await node.groupEdits.receive(GROUP_ID, ANA, editOf(6, "never mind"));
    inGroup.members = new Set([BOB]);
    await node.storeMessage(anas(6, "@me again", { mentioned: true, mentions: NAMES_ME }));
    expect(heard[1].event.mention).toBe(true);
    expect(await heard[1].row).toMatchObject({ text: "@me again", mentioned: true });
    expect((await heard[1].row)?.edit).toBeUndefined();
  });
});

describe("a contact's message whose edit came first", () => {
  it("rings once, and the page reads the edited text", async () => {
    const { node, heard } = await started();
    now += 1_000;
    const wire = "W".repeat(22);
    const edit: WireEdit = { id: wire, e: 1, ts: now, m: "later text" };
    node.chatOps.editBuffer.hold(CHAT, edit);
    await node.storeMessage({ linkId: CHAT, id: `peer_${wire}`, text: "first text", sender: "peer", timestamp: now, via: "datalink" });
    expect(heard).toHaveLength(1);
    expect(heard[0].event.mention).toBeUndefined();
    expect(await heard[0].row).toMatchObject({ text: "later text", edit: { seq: 1, history: [{ text: "first text" }] } });
  });
});
