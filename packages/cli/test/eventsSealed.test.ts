import { mkdirSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import type { EngineState, LinkView, StoredMessage } from "@ghostly/browser/shared/types";
import { EventHub, type GhostlyEvent } from "../src/events";
import { openCliMessageStore } from "../src/runtime/profileMessageStore";
import { openPersistentIndexedDb } from "../src/runtime/storage";
// covers: headless.events, headless.storage

/**
 * A sealed profile's event journal: what the stream tells (texts, edits, replies, names) is on disk sealed, and read
 * back whole with the profile's key.
 */
let dir: string;
beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "ghostly-events-sealed-"));
  await openPersistentIndexedDb(join(dir, "db"));
});

const SECRET = "Zanzibar-marker";
const link = (id: string, fields: Partial<LinkView> = {}) => ({ id, peerPubKeyZ32: "peer" + id, createdAt: 1, lastMessageAt: 0, profile: "paired-chat/1", textDelivery: "dht", pairing: { status: "connecting" }, ...fields }) as unknown as LinkView;
const state = (links: LinkView[], groups: unknown[] = []) => ({ links, groups, settings: {}, transport: {} }) as unknown as EngineState;
const message = (linkId: string, id: string, fields: Partial<StoredMessage> = {}): StoredMessage => ({ linkId, id, text: `${SECRET} ${id}`, sender: "peer", timestamp: 1, via: "datalink", ...fields });

/** Every file of the journal (`.tmp`, `.dropped`, `.reserved` too) that holds the marker in the clear. */
function leaking(folder: string, journal: string): string[] {
  return readdirSync(folder).filter((file) => file.startsWith(journal) && readFileSync(join(folder, file)).includes(SECRET));
}

async function hub(journal: string, key: Buffer | null, seenDb = journal) {
  const h = new EventHub(join(dir, journal), () => 1000, seenDb, key);
  await h.open();
  const events: GhostlyEvent[] = [];
  h.onEvent((e) => events.push(e));
  return { h, events };
}

describe("a sealed profile's event journal", () => {
  it("keeps no text, edit, reply, name or file name in the clear, and replays them all with the key", async () => {
    const key = randomBytes(32);
    const { h, events } = await hub("sealed.jsonl", key);
    h.baseline(state([link("c1")], [{ id: "g1", name: `${SECRET} group`, status: "active", members: [{ key: "ana" }] }]), new Map());
    h.sink.post({ kind: "state", state: state([link("c1", { label: `${SECRET} label` }), link("c2")], [{ id: "g1", name: `${SECRET} group`, status: "active", members: [{ key: "ana" }] }]) });
    h.sink.post({ kind: "message-changes", linkId: "c1", messages: [message("c1", "m1"), message("c1", "m2", { file: { id: "c1-in-f1", name: `${SECRET}.pdf`, size: 1, mime: "application/pdf" } } as Partial<StoredMessage>)], deleted: [] });
    h.sink.post({ kind: "message-changes", linkId: "c1", messages: [message("c1", "m3", { replyTo: { id: "m1", snippet: `${SECRET} m1`, from: "peer", messageId: "m1" } })], deleted: [] });
    h.sink.post({ kind: "message-changes", linkId: "c1", messages: [message("c1", "m2", { text: `${SECRET} edited`, edit: { seq: 1, at: 5, history: [] } } as Partial<StoredMessage>)], deleted: [] });
    h.sink.post({ kind: "message-changes", linkId: "group:g1", messages: [message("group:g1", "y", { member: "ana" })], deleted: [] });
    h.emit("chat.renamed", "named", { chat: "c2", name: `${SECRET} name` });
    expect(JSON.stringify(events)).toContain(SECRET);
    expect(leaking(dir, "sealed.jsonl")).toEqual([]);

    const told = h.replay(0);
    expect(told).toEqual(events);
    h.release();
    const again = await hub("sealed.jsonl", key, "sealed-again");
    expect(again.h.replay(0)).toEqual(told);
    // Without the key, nothing of it is read.
    const locked = await hub("sealed.jsonl", null, "sealed-locked");
    expect(JSON.stringify(locked.h.replay(0))).not.toContain(SECRET);

    // A deletion still takes its events out, and the reply that quotes it keeps no text of it.
    again.h.baseline(state([link("c1", { label: `${SECRET} label` }), link("c2")], [{ id: "g1", name: `${SECRET} group`, status: "active", members: [{ key: "ana" }] }]), new Map([["c1", [message("c1", "m1"), message("c1", "m2"), message("c1", "m3")]]]));
    again.h.sink.post({ kind: "message-changes", linkId: "c1", messages: [], deleted: ["m1"] });
    const left = again.h.replay(0);
    expect(left.filter((e) => e.messageId === "m1" || (e.message as { id?: string } | undefined)?.id === "m1").map((e) => e.type)).toEqual(["message.deleted"]);
    expect(left.find((e) => (e.message as { id?: string } | undefined)?.id === "m3")).toMatchObject({ message: { replyTo: { id: "m1", snippet: "", deleted: true } } });
    expect(leaking(dir, "sealed.jsonl")).toEqual([]);
  });

  it("seals a journal written in the clear before the profile was sealed", async () => {
    const { h, events } = await hub("before.jsonl", null);
    h.baseline(state([link("c1")]), new Map());
    h.sink.post({ kind: "message-changes", linkId: "c1", messages: [message("c1", "m1")], deleted: [] });
    h.release();
    expect(leaking(dir, "before.jsonl")).toEqual(["before.jsonl"]);
    const sealed = await hub("before.jsonl", randomBytes(32), "before-sealed");
    expect(leaking(dir, "before.jsonl")).toEqual([]);
    expect(sealed.h.replay(0)).toEqual(events);
  });

  it("is given its key by a sealed profile's store, and none by a profile that is not sealed", async () => {
    const at = (name: string) => {
      const folder = join(dir, name);
      mkdirSync(join(folder, "db"), { recursive: true });
      return { name, dir: folder, db: join(folder, "db") };
    };
    const sealed = await openCliMessageStore(at("p-sealed"), { storageKey: randomBytes(32) });
    try {
      expect(sealed.eventsKey).toHaveLength(32);
    } finally {
      sealed.sqliteStore?.close();
      sealed.releaseKeys();
    }
    const plain = await openCliMessageStore(at("p-plain"));
    try {
      expect(plain.eventsKey).toBeNull();
    } finally {
      plain.sqliteStore?.close();
      plain.releaseKeys();
    }
  });
});
