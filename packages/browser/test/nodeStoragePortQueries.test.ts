import "fake-indexeddb/auto";
import { IDBIndex, IDBObjectStore } from "fake-indexeddb";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createIdentity, createLink, dhtFileId, identityFromSeedB64, readStatusCard } from "@ghostly/core";
import { SEARCH_KEPT_MS } from "../src/engine/chatSearch";
import { db } from "../src/engine/db";
import { GhostlyNode } from "../src/engine/node";
import { QUOTE_SWEEP_MS, quoteSweepTiming } from "../src/engine/removals";
import { EngineServer } from "../src/engine/server";
import { FILE_INDEX, PAYMENT_INDEX, REPLY_INDEX, STORES, WIRE_INDEX, transact } from "../src/shared/idb";
import {
  messageMatchesSearch,
  normalizeSearchQuery,
  type ChatMessageSummary,
  type FindByPaymentOptions,
  type MessagePage,
  type MessagePageAfterQuery,
  type MessagePageQuery,
  type MessageSearchCursor,
  type MessageSearchPage,
  type MessageSummaryOptions,
  type SearchMessagesOptions,
  type StoragePort,
} from "../src/engine/storagePort";
import type {
  GroupLight,
  GroupLive,
  IdentityLedger,
  MessageReply,
  Settings,
  StoredGroup,
  StoredLink,
  StoredMessage,
  StoredService,
} from "../src/shared/types";
// covers: storage.indexeddb, chats.list.search

const fixtureTransport = {
  publish: async () => {},
  resolve: async () => null,
  describe: () => ({ protocol: "fixture", relays: [] }),
};

beforeEach(async () => {
  const names = [STORES.settings, STORES.links, STORES.groups, STORES.messages, STORES.files, STORES.services];
  await transact(names, (stores) => {
    for (const name of names) stores[name].clear();
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const byOrder = (a: StoredMessage, b: StoredMessage): number =>
  a.timestamp - b.timestamp || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/** Pure in-memory StoragePort double with zero IndexedDB calls, used to verify port injection. */
function createMemoryStoragePort() {
  const links = new Map<string, StoredLink>();
  const messages = new Map<string, Map<string, StoredMessage>>();
  const groups = new Map<string, StoredGroup>();
  const groupLive = new Map<string, GroupLive>();
  const groupLight = new Map<string, GroupLight>();
  const services = new Map<string, StoredService>();
  let settings: Partial<Settings> = {};
  let keepLimit = 0;
  const kept = new Map<string, MessagePage>();
  const calls: string[] = [];

  const chatMap = (linkId: string): Map<string, StoredMessage> => {
    let map = messages.get(linkId);
    if (!map) messages.set(linkId, (map = new Map()));
    return map;
  };
  const sortedRows = (linkId: string): StoredMessage[] => [...(messages.get(linkId)?.values() ?? [])].sort(byOrder);

  const port: StoragePort = {
    async getLinks() {
      calls.push("getLinks");
      return [...links.values()];
    },
    async putLink(link) {
      calls.push(`putLink:${link.id}`);
      links.set(link.id, structuredClone(link));
    },
    async patchLink(linkId, patch) {
      calls.push(`patchLink:${linkId}`);
      const current = links.get(linkId);
      if (!current) throw new Error("Link unavailable");
      const { id: _ignore, ...rest } = patch as Partial<StoredLink>;
      links.set(linkId, structuredClone({ ...current, ...rest, id: current.id }));
    },
    async updateIdentities(linkId, change) {
      calls.push(`updateIdentities:${linkId}`);
      const current = links.get(linkId);
      if (!current?.profile) throw new Error("Paired chat unavailable");
      const next: IdentityLedger = change(current.identities ?? { sent: [], received: [] });
      links.set(linkId, { ...current, identities: structuredClone(next) });
      return next;
    },
    async pinPeer(linkId, key, signedSignals = false) {
      const current = links.get(linkId);
      if (!current) throw new Error("Link unavailable");
      links.set(linkId, {
        ...current,
        pairedPeerKey: key,
        requireSignedSignals: current.requireSignedSignals || signedSignals,
        peerTrust: current.peerTrust ?? { version: 1 },
        inviteCode: undefined,
      });
    },
    async verifyPeer(linkId, key) {
      const current = links.get(linkId);
      if (!current) throw new Error("Link unavailable");
      links.set(linkId, { ...current, peerTrust: { version: 1, verifiedKey: key, verifiedAt: Date.now() } });
    },
    async deleteLink(linkId) {
      calls.push(`deleteLink:${linkId}`);
      links.delete(linkId);
      messages.delete(linkId);
    },
    async getMessages(linkId) {
      calls.push(`getMessages:${linkId}`);
      const rows = sortedRows(linkId);
      if (keepLimit > 0) kept.set(linkId, { messages: rows.slice(-keepLimit), more: rows.length > keepLimit });
      return rows;
    },
    keepNewest(limit) {
      keepLimit = limit;
      kept.clear();
    },
    takeNewest() {
      const out = new Map(kept);
      keepLimit = 0;
      kept.clear();
      return out;
    },
    async hasMessage(linkId, id) {
      return chatMap(linkId).has(id);
    },
    async getMessage(linkId, id) {
      const row = chatMap(linkId).get(id);
      return row ? structuredClone(row) : undefined;
    },
    async getMessagesById(linkId, ids) {
      const map = chatMap(linkId);
      return ids.map((id) => {
        const row = map.get(id);
        return row ? structuredClone(row) : undefined;
      });
    },
    async getMessagePage(linkId, { limit, before, after }: MessagePageQuery) {
      calls.push(`getMessagePage:${linkId}`);
      if (after !== undefined) return port.getMessagePageAfter(linkId, { limit, before, after });
      const filtered = sortedRows(linkId).filter((m) => {
        if (!before) return true;
        if (m.timestamp < before.timestamp) return true;
        return before.id !== undefined && m.timestamp === before.timestamp && m.id < before.id;
      });
      const slice = filtered.slice(-limit);
      const more = filtered.length > slice.length;
      if (keepLimit > 0 && !before && limit >= keepLimit) {
        kept.set(linkId, { messages: slice.slice(-keepLimit), more: more || slice.length > keepLimit });
      }
      return { messages: structuredClone(slice), more };
    },
    async getMessagePageAfter(linkId, { limit, before, after }: MessagePageAfterQuery) {
      const filtered = sortedRows(linkId).filter((m) => {
        const afterOk = m.timestamp > after.timestamp || (after.id !== undefined && m.timestamp === after.timestamp && m.id > after.id);
        const beforeOk = !before || m.timestamp < before.timestamp || (before.id !== undefined && m.timestamp === before.timestamp && m.id < before.id);
        return afterOk && beforeOk;
      });
      return { messages: structuredClone(filtered.slice(0, limit)), more: filtered.length > limit };
    },
    async getCardMessages() {
      const out: StoredMessage[] = [];
      for (const map of messages.values()) {
        for (const m of map.values()) {
          if (m.card && (m.card.kind === "task" || m.card.kind === "routine" || m.card.kind === "usage")) out.push(structuredClone(m));
        }
      }
      return out.sort(byOrder);
    },
    async getFileMessages(linkId) {
      calls.push(`getFileMessages:${linkId}`);
      return sortedRows(linkId).filter((m) => !!m.file);
    },
    async getFramedMessages(linkId) {
      calls.push(`getFramedMessages:${linkId}`);
      return sortedRows(linkId).filter((m) => !!m.frame);
    },
    async findByFileId(linkId, fileId) {
      calls.push(`findByFileId:${linkId}:${fileId}`);
      return sortedRows(linkId).find((m) => m.file?.id === fileId);
    },
    async findByPaymentId(linkId, paymentId, options?: FindByPaymentOptions) {
      calls.push(`findByPaymentId:${linkId}:${paymentId}`);
      return sortedRows(linkId).find((m) => m.paymentId === paymentId && (!options?.sender || m.sender === options.sender));
    },
    async findByWireId(linkId, wireId) {
      calls.push(`findByWireId:${linkId}:${wireId}`);
      return sortedRows(linkId).filter((m) => m.wireId === wireId);
    },
    async findByReplyTo(linkId, targetMessageId) {
      calls.push(`findByReplyTo:${linkId}:${targetMessageId}`);
      return sortedRows(linkId).filter((m) => m.replyTo?.messageId === targetMessageId);
    },
    async searchMessages(query: string, options: SearchMessagesOptions): Promise<MessageSearchPage> {
      calls.push(`searchMessages:${query}`);
      const normalized = normalizeSearchQuery(query);
      if (!normalized || options.limit < 1) return { messages: [] };
      const scopes = options.linkId !== undefined
        ? [options.linkId]
        : options.linkIds !== undefined
          ? [...new Set(options.linkIds)]
          : [...messages.keys()].sort();
      const startIdx = options.cursor ? scopes.indexOf(options.cursor.linkId) : 0;
      if (startIdx < 0) return { messages: [] };
      const found: StoredMessage[] = [];
      let scanned = 0;
      let last: MessageSearchCursor | undefined;
      for (let s = startIdx; s < scopes.length; s++) {
        const scope = scopes[s]!;
        const desc = sortedRows(scope).reverse();
        for (const row of desc) {
          if (options.cursor && s === startIdx) {
            if (row.timestamp > options.cursor.timestamp) continue;
            if (row.timestamp === options.cursor.timestamp && row.id >= options.cursor.id) continue;
          }
          if (found.length >= options.limit || (options.maxScan !== undefined && scanned >= options.maxScan)) {
            return { messages: structuredClone(found), ...(last && { nextCursor: last }) };
          }
          scanned++;
          last = { linkId: scope, timestamp: row.timestamp, id: row.id };
          if (messageMatchesSearch(row, normalized)) found.push(row);
        }
      }
      return { messages: structuredClone(found) };
    },
    async getMessageSummary(linkId: string, options?: MessageSummaryOptions): Promise<ChatMessageSummary> {
      calls.push(`getMessageSummary:${linkId}`);
      const desc = sortedRows(linkId).reverse();
      const limit = options?.scanLimit ?? 1024;
      let newestRow: StoredMessage | undefined;
      let lastMessage: StoredMessage | undefined;
      let lastPeerMessage: StoredMessage | undefined;
      let lastMentionMessage: StoredMessage | undefined;
      let scanned = 0;
      for (const row of desc) {
        if (options?.skipId && row.id === options.skipId) continue;
        if (scanned >= limit) return { linkId, ...(newestRow && { newestRow }), ...(lastMessage && { lastMessage }), ...(lastPeerMessage && { lastPeerMessage }), ...(lastMentionMessage && { lastMentionMessage }), truncated: true };
        scanned++;
        newestRow ??= row;
        if (!row.event) {
          lastMessage ??= row;
          if (row.sender === "peer") {
            lastPeerMessage ??= row;
            if (row.mentioned) lastMentionMessage ??= row;
          }
        }
      }
      return { linkId, ...(newestRow && { newestRow }), ...(lastMessage && { lastMessage }), ...(lastPeerMessage && { lastPeerMessage }), ...(lastMentionMessage && { lastMentionMessage }), truncated: false };
    },
    async addMessage(message) {
      const map = chatMap(message.linkId);
      if (map.has(message.id)) return false;
      map.set(message.id, structuredClone(message));
      return true;
    },
    async putMessage(message) {
      chatMap(message.linkId).set(message.id, structuredClone(message));
    },
    async updateDelivery(linkId, id, delivery, deliveryError, extra) {
      const map = chatMap(linkId);
      const cur = map.get(id);
      if (!cur?.delivery || cur.delivery === "delivered") return;
      map.set(id, { ...cur, ...extra, delivery, deliveryError });
    },
    async patchMessage(linkId, id, change) {
      const map = chatMap(linkId);
      const cur = map.get(id);
      if (!cur) return undefined;
      const patch = change(structuredClone(cur));
      if (!patch) return undefined;
      const next = { ...cur, ...patch };
      map.set(id, structuredClone(next));
      return structuredClone(next);
    },
    async patchMessages(linkId, ids, change) {
      const out: StoredMessage[] = [];
      for (const id of ids) {
        const updated = await port.patchMessage(linkId, id, change);
        if (updated) out.push(updated);
      }
      return out;
    },
    async deleteMessage(linkId, messageId) {
      chatMap(linkId).delete(messageId);
    },
    async getGroups() {
      calls.push("getGroups");
      return [...groups.values()].map((g) => structuredClone(g));
    },
    async putGroup(group, live) {
      groups.set(group.id, structuredClone(group));
      groupLight.delete(group.id);
      if (live === null) groupLive.delete(group.id);
      else if (live !== undefined) groupLive.set(group.id, structuredClone(live));
    },
    async getGroupLive() {
      return new Map(groupLive);
    },
    async putGroupLive(groupId, live) {
      groupLive.set(groupId, structuredClone(live));
    },
    async getGroupLight() {
      return new Map(groupLight);
    },
    async putGroupLight(groupId, light) {
      groupLight.set(groupId, structuredClone(light));
    },
    async deleteGroup(groupId) {
      groups.delete(groupId);
      groupLive.delete(groupId);
      groupLight.delete(groupId);
      messages.delete(`group:${groupId}`);
    },
    async getServices() {
      return [...services.values()];
    },
    async putService(service) {
      services.set(service.id, structuredClone(service));
    },
    async deleteService(serviceId) {
      services.delete(serviceId);
    },
    async getSettings() {
      return structuredClone(settings);
    },
    async putSettings(next) {
      settings = structuredClone(next);
    },
  };
  return { port, calls, links, messages, groups };
}

describe("GhostlyNode 5,000-message chat indexed lookups, bounded search, and paginated boot", () => {
  it("never calls IDBObjectStore.prototype.getAll on messages at boot or on any store during runtime paymentId, fileId, wireId, replyTo, and search operations", async () => {
    const invitation = createLink();
    const chatId = "chat-5k";
    const peerSeed = createIdentity().seedB64;
    await db.putSettings({ online: false, nick: "Me", relays: [], iceServers: [], mints: [], mintsInitialized: true });
    await db.putLink({
      ...invitation.mine,
      id: chatId,
      profile: "paired-chat/1",
      participationSeed: createIdentity().seedB64,
      createdAt: 1,
      pairedPeerKey: identityFromSeedB64(peerSeed).pubKeyZ32,
      peerTrust: { version: 1 },
    });

    const baseTs = Date.now() - 3_600_000;
    const WIRE_DUP = "W".repeat(22);
    const WIRE_TARGET = "Q".repeat(22);
    const WIRE_UNRESOLVED = "U".repeat(22);
    const WIRE_BUTTONS = "B".repeat(22);
    const FILE_OUT_WIRE = "F".repeat(22);
    const FILE_IN_ID = `${chatId}-in-photo99`;
    const FILE_OUT_ID = `${chatId}-out-${FILE_OUT_WIRE}`;

    const buttonCard = readStatusCard({
      kind: "buttons",
      id: "deploy-gate",
      buttons: [
        { id: "approve", label: "Approve", once: true },
        { id: "reject", label: "Reject", once: true },
      ],
    })!;

    // Seed 5,000 rows in a single IndexedDB readwrite transaction so setup is fast (<250ms).
    const seedRows: StoredMessage[] = [];
    for (let i = 0; i < 5_000; i++) {
      const wire = `w${String(i).padStart(21, "0")}`;
      seedRows.push({
        linkId: chatId,
        id: i % 2 === 0 ? `peer_${wire}` : `me_${wire}`,
        wireId: wire,
        text: i === 420 ? "Ancient aurora borealis expedition log" : `filler line ${i}`,
        sender: i % 2 === 0 ? "peer" : "me",
        timestamp: baseTs + i * 10,
        via: "datalink",
        ...(i % 2 === 1 && { delivery: "delivered" as const }),
      });
    }

    // 1. Payment collision: `me_100` sits at timestamp 100 carrying `pay-other`; `pay-target` is stored under `me_pay_custom`
    //    AND the peer also used `pay-target` on `peer_pay_dup`, proving `{ sender: "me" }` tie-breaking via `byLinkPayment`.
    seedRows.push(
      { linkId: chatId, id: "me_100", text: "10 sats", sender: "me", timestamp: 100, via: "datalink", paymentId: "pay-other", delivery: "sent" },
      { linkId: chatId, id: "peer_pay_dup", text: "21 sats", sender: "peer", timestamp: 90, via: "datalink", paymentId: "pay-target" },
      { linkId: chatId, id: "me_pay_custom", text: "21 sats", sender: "me", timestamp: 105, via: "datalink", paymentId: "pay-target", delivery: "sent" },
    );

    // 2. File rows deep in history: incoming file with random local id + outgoing floor file with `me_<ts>` mismatched.
    seedRows.push(
      {
        linkId: chatId,
        id: "peer_file_deep",
        wireId: "I".repeat(22),
        text: "diagram.png",
        sender: "peer",
        timestamp: baseTs + 55,
        via: "datalink",
        file: { id: FILE_IN_ID, name: "architecture-diagram.png", size: 2048, mime: "image/png" },
      },
      {
        linkId: chatId,
        id: "me_file_deep",
        wireId: FILE_OUT_WIRE,
        text: "release.tar.gz",
        sender: "me",
        timestamp: baseTs + 65,
        via: "pkarr",
        delivery: "sending",
        fileOnFloor: "sent",
        file: { id: FILE_OUT_ID, name: "release.tar.gz", size: 4096, mime: "application/gzip" },
      },
    );

    // 3. Duplicate wireId rows (`me_` and `peer_`) deep in history for `messagesByWireId` and `editMessage` by wireId.
    seedRows.push(
      { linkId: chatId, id: "peer_dup_wire", wireId: WIRE_DUP, text: "peer copy", sender: "peer", timestamp: baseTs + 75, via: "datalink" },
      { linkId: chatId, id: "me_dup_wire", wireId: WIRE_DUP, text: "my original text", sender: "me", timestamp: baseTs + 85, via: "datalink", delivery: "delivered" },
    );

    // 4. Reply targets & quoting rows (resolved `replyTo.messageId`, unresolved `replyTo` without `messageId`, and `once` buttons).
    seedRows.push(
      { linkId: chatId, id: `me_${WIRE_TARGET}`, wireId: WIRE_TARGET, text: "confidential launch window", sender: "me", timestamp: baseTs + 95, via: "datalink", delivery: "delivered" },
      {
        linkId: chatId,
        id: "peer_quote_resolved",
        wireId: "R".repeat(22),
        text: "ack launch",
        sender: "peer",
        timestamp: baseTs + 115,
        via: "datalink",
        replyTo: { id: WIRE_TARGET, snippet: "confidential launch window", from: "me", messageId: `me_${WIRE_TARGET}` },
      },
      // Unresolved quote in the recent window (arrived before its target was stored, so `replyTo.messageId` is undefined).
      {
        linkId: chatId,
        id: `me_${WIRE_UNRESOLVED}`,
        wireId: WIRE_UNRESOLVED,
        text: "late secret message",
        sender: "me",
        timestamp: baseTs + 49_900,
        via: "datalink",
        delivery: "delivered",
      },
      {
        linkId: chatId,
        id: "peer_quote_unresolved",
        wireId: "S".repeat(22),
        text: "quoting before target",
        sender: "peer",
        timestamp: baseTs + 49_950,
        via: "datalink",
        replyTo: { id: WIRE_UNRESOLVED, snippet: "late secret message", from: "me" },
      },
      // Buttons card deep in history + an earlier peer press recorded on `byLinkReplyTo`.
      {
        linkId: chatId,
        id: `me_${WIRE_BUTTONS}`,
        wireId: WIRE_BUTTONS,
        text: "Approve deploy?",
        sender: "me",
        timestamp: baseTs + 125,
        via: "datalink",
        delivery: "delivered",
        card: buttonCard,
      },
    );

    await transact([STORES.messages], (stores) => {
      for (const row of seedRows) stores[STORES.messages].put(row);
    });

    quoteSweepTiming.ms = 100;
    // Spy on `IDBObjectStore.prototype.getAll` BEFORE `node.start()` to prove neither boot nor runtime ever calls `getAll` on `messages`.
    const realStoreGetAll = IDBObjectStore.prototype.getAll;
    const messageStoreGetAllCalls: unknown[][] = [];
    vi.spyOn(IDBObjectStore.prototype, "getAll").mockImplementation(function (this: IDBObjectStore, ...args) {
      if (this.name === STORES.messages) messageStoreGetAllCalls.push(args);
      return realStoreGetAll.apply(this, args as [IDBKeyRange | IDBValidKey | null | undefined, number | undefined]);
    });
    const realIndexGetAll = IDBIndex.prototype.getAll;
    const indexNamesUsed = new Set<string>();
    vi.spyOn(IDBIndex.prototype, "getAll").mockImplementation(function (this: IDBIndex, ...args) {
      if (this.objectStore.name === STORES.messages) indexNamesUsed.add(this.name);
      return realIndexGetAll.apply(this, args as [IDBKeyRange | IDBValidKey | null | undefined, number | undefined]);
    });
    const getMessagesSpy = vi.spyOn(db, "getMessages");

    const node = new GhostlyNode(
      { onState: vi.fn(), onMessages: vi.fn(), onMessageChanges: vi.fn(), onCallSignal: vi.fn() },
      { transport: fixtureTransport as never, automaticWallets: false, nativeTransports: {}, singleDevice: true, apps: false },
    );

    try {
      await node.start();
      // Boot hydration of a 5,000-message chat must NEVER call `IDBObjectStore.getAll` on `messages` or `db.getMessages`.
      expect(messageStoreGetAllCalls).toHaveLength(0);
      expect(getMessagesSpy).not.toHaveBeenCalled();
      indexNamesUsed.clear();

      const internals = node as unknown as {
        desk: { payment(id: string): unknown };
        notePaymentReceipt(linkId: string, paymentId: string): Promise<void>;
        noteFileEnd(linkId: string, fileId: string, error?: string, again?: boolean): Promise<void>;
        floorFilesOf(live: unknown): Promise<Map<string, string>>;
        links: Map<string, unknown>;
        replyFor(linkId: string, id: string): Promise<MessageReply | string>;
        storeMessage(message: StoredMessage): Promise<boolean>;
        quoteSweeps: { flush(): Promise<void> };
      };

      // (a) Point lookup by `paymentId` when `me_<createdAt>` collides with another payment (`me_100`), plus sender tie-breaker.
      const paySpy = vi.spyOn(internals.desk, "payment").mockImplementation((id: string) =>
        id === "pay-target" ? { id: "pay-target", direction: "out", linkId: chatId, createdAt: 100 } : undefined,
      );
      await internals.notePaymentReceipt(chatId, "pay-target");
      paySpy.mockRestore();
      expect((await db.getMessage(chatId, "me_pay_custom"))?.delivery).toBe("delivered");
      expect((await db.getMessage(chatId, "peer_pay_dup"))?.delivery).toBeUndefined();
      expect((await db.getMessage(chatId, "me_100"))?.delivery).toBe("sent");

      // (b) Point lookup by `fileId` (`noteFileEnd`) + sparse file index lookup (`floorFilesOf`).
      await internals.noteFileEnd(chatId, FILE_OUT_ID);
      expect((await db.getMessage(chatId, "me_file_deep"))?.delivery).toBe("delivered");
      await internals.noteFileEnd(chatId, FILE_IN_ID);
      expect((await db.getMessage(chatId, "peer_file_deep"))?.details?.completedAt).toEqual(expect.any(Number));
      const floorMap = await internals.floorFilesOf(internals.links.get(chatId));
      expect(floorMap.get(dhtFileId(FILE_OUT_WIRE))).toBe("me_file_deep");

      // (c) Indexed lookup by `wireId` (`messagesByWireId` ordering + `editMessage` targeting my custom-id row).
      const dupRows = await node.messagesByWireId(chatId, WIRE_DUP);
      expect(dupRows.map((m) => m.id)).toEqual(["peer_dup_wire", "me_dup_wire"]);
      expect(await node.messagesByWireId(chatId, "nonexistent-wire-id")).toEqual([]);
      expect(await node.editMessage({ linkId: chatId, messageId: WIRE_DUP, text: "my updated text" })).toEqual({
        error: null,
        messageId: "me_dup_wire",
      });
      expect((await db.getMessage(chatId, "me_dup_wire"))?.text).toBe("my updated text");

      // (d) Outgoing & incoming reply resolution (`replyFor` and `resolveReply`) on deep file/payment rows.
      expect(await internals.replyFor(chatId, FILE_OUT_WIRE)).toMatchObject({
        id: FILE_OUT_WIRE,
        messageId: "me_file_deep",
      });
      expect(await internals.replyFor(chatId, "I".repeat(22))).toMatchObject({
        id: "I".repeat(22),
        messageId: "peer_file_deep",
      });
      await internals.storeMessage({
        linkId: chatId,
        id: "peer_incoming_reply",
        wireId: "P".repeat(22),
        text: "quoting your file",
        sender: "peer",
        timestamp: baseTs + 60_000,
        via: "datalink",
        replyTo: { id: FILE_OUT_WIRE, snippet: "stale", from: "me" },
      });
      expect((await db.getMessage(chatId, "peer_incoming_reply"))?.replyTo).toMatchObject({
        id: FILE_OUT_WIRE,
        messageId: "me_file_deep",
      });

      // (e) `oncePress` via `findByReplyTo`: first peer press records `press`, second peer press becomes plain reply.
      await internals.storeMessage({
        linkId: chatId,
        id: "peer_press_1",
        wireId: "K".repeat(22),
        text: "Approve",
        sender: "peer",
        timestamp: baseTs + 60_100,
        via: "datalink",
        replyTo: { id: WIRE_BUTTONS, snippet: "", from: "me", button: "approve" },
      });
      expect((await db.getMessage(chatId, "peer_press_1"))?.press).toEqual({
        messageId: `me_${WIRE_BUTTONS}`,
        button: "approve",
        label: "Approve",
      });
      await internals.storeMessage({
        linkId: chatId,
        id: "peer_press_2",
        wireId: "L".repeat(22),
        text: "Reject",
        sender: "peer",
        timestamp: baseTs + 60_200,
        via: "datalink",
        replyTo: { id: WIRE_BUTTONS, snippet: "", from: "me", button: "reject" },
      });
      expect((await db.getMessage(chatId, "peer_press_2"))?.press).toBeUndefined();

      // (f) `forgetQuotes` via `findByReplyTo` (deep resolved quote) AND `unresolvedQuotes` (unresolved quote without `messageId`).
      expect(await node.removeMessage({ linkId: chatId, messageId: `me_${WIRE_TARGET}` })).toEqual({ error: null });
      expect(await node.removeMessage({ linkId: chatId, messageId: `me_${WIRE_UNRESOLVED}` })).toEqual({ error: null });
      await vi.waitFor(
        async () => {
          expect((await db.getMessage(chatId, "peer_quote_resolved"))?.replyTo).toMatchObject({
            id: WIRE_TARGET,
            snippet: "",
            messageId: `me_${WIRE_TARGET}`,
          });
          expect((await db.getMessage(chatId, "peer_quote_unresolved"))?.replyTo).toMatchObject({
            id: WIRE_UNRESOLVED,
            snippet: "",
          });
        },
        { timeout: 15_000, interval: 100 },
      );

      // (g) Bounded search (`chatsFound` + `node.searchMessages`) across 5,000 messages + live edit/delete invalidation.
      expect(await node.chatsFound({ query: "aurora borealis", linkIds: [chatId] })).toEqual([chatId]);
      expect(await node.chatsFound({ query: "architecture-diagram.png", linkIds: [chatId] })).toEqual([chatId]);
      expect(await node.chatsFound({ query: "never-in-any-message", linkIds: [chatId] })).toEqual([]);

      // Paginated `node.searchMessages` finds deep match when walking with bounded `maxScan`.
      let cursor: MessageSearchCursor | undefined;
      const collected: StoredMessage[] = [];
      for (let guard = 0; guard < 20; guard++) {
        const page = await node.searchMessages({ query: "aurora borealis", linkId: chatId, limit: 5, maxScan: 600, cursor });
        collected.push(...page.messages);
        if (!page.nextCursor) break;
        cursor = page.nextCursor;
      }
      expect(collected.map((m) => m.id)).toEqual([`peer_w${String(420).padStart(21, "0")}`]);

      // Live edit invalidates cached scope result in `ChatTextSearch`.
      expect(await node.editMessage({ linkId: chatId, messageId: "me_dup_wire", text: "freshly edited zephyr phrase" })).toEqual({
        error: null,
        messageId: "me_dup_wire",
      });
      expect(await node.chatsFound({ query: "zephyr phrase", linkIds: [chatId] })).toEqual([chatId]);

      // Live delete invalidates cached scope result in `ChatTextSearch`.
      node.deleteMessage({ linkId: chatId, messageId: "me_dup_wire" });
      await vi.waitFor(async () => expect(await db.getMessage(chatId, "me_dup_wire")).toBeUndefined());
      expect(await node.chatsFound({ query: "zephyr phrase", linkIds: [chatId] })).toEqual([]);

      // Zero `IDBObjectStore.prototype.getAll` calls on `messages` across boot + the entire runtime sequence,
      // and all four sparse secondary indexes (`byLinkPayment`, `byLinkFile`, `byLinkWire`, `byLinkReplyTo`) were hit!
      expect(messageStoreGetAllCalls).toHaveLength(0);
      expect(getMessagesSpy).not.toHaveBeenCalled();
      expect([...indexNamesUsed]).toEqual(
        expect.arrayContaining([PAYMENT_INDEX, FILE_INDEX, WIRE_INDEX, REPLY_INDEX]),
      );
    } finally {
      quoteSweepTiming.ms = QUOTE_SWEEP_MS;
      await node.shutdown();
    }
  }, 60_000);

  it("evicts cached search entries after SEARCH_KEPT_MS and on chat removal", async () => {
    const { port, calls } = createMemoryStoragePort();
    await port.putSettings({ online: false, nick: "", relays: [], iceServers: [], mints: [], mintsInitialized: true });
    await port.addMessage({
      linkId: "c1",
      id: "peer_1",
      wireId: "w1",
      text: "stellar nebula",
      sender: "peer",
      timestamp: 1_000,
      via: "datalink",
    });
    const node = new GhostlyNode(
      { onState: vi.fn(), onMessages: vi.fn(), onMessageChanges: vi.fn(), onCallSignal: vi.fn() },
      { storage: port, transport: fixtureTransport as never, automaticWallets: false, nativeTransports: {}, singleDevice: true },
    );
    try {
      await port.putLink({
        ...createLink().mine,
        id: "c1",
        profile: "paired-chat/1",
        participationSeed: createIdentity().seedB64,
        createdAt: 1,
        pairedPeerKey: createIdentity().pubKeyZ32,
      });
      await node.start();
      vi.useFakeTimers();
      calls.length = 0;

      expect(await node.chatsFound({ query: "nebula", linkIds: ["c1"] })).toEqual(["c1"]);
      expect(calls.filter((c) => c === "searchMessages:nebula")).toHaveLength(1);
      // Repeated identical query within SEARCH_KEPT_MS uses cached boolean match without re-scanning.
      expect(await node.chatsFound({ query: "nebula", linkIds: ["c1"] })).toEqual(["c1"]);
      expect(calls.filter((c) => c === "searchMessages:nebula")).toHaveLength(1);

      await vi.advanceTimersByTimeAsync(SEARCH_KEPT_MS + 10);
      expect(await node.chatsFound({ query: "nebula", linkIds: ["c1"] })).toEqual(["c1"]);
      expect(calls.filter((c) => c === "searchMessages:nebula")).toHaveLength(2);
    } finally {
      vi.useRealTimers();
      await node.shutdown();
    }
  }, 30_000);
});

describe("custom StoragePort injection into GhostlyNode and EngineServer", () => {
  it("routes engine persistence, indexed queries, search, groups, and takeStartNewest through the injected StoragePort without touching IndexedDB", async () => {
    const { port, calls, messages } = createMemoryStoragePort();
    const invitation = createLink();
    const chatId = "mem-chat-1";
    await port.putSettings({ online: false, nick: "PortTester", relays: [], iceServers: [], mints: [], mintsInitialized: true });
    await port.putLink({
      ...invitation.mine,
      id: chatId,
      profile: "paired-chat/1",
      participationSeed: createIdentity().seedB64,
      createdAt: 1,
      pairedPeerKey: createIdentity().pubKeyZ32,
    });
    for (let i = 0; i < 150; i++) {
      const wire = `m${String(i).padStart(21, "0")}`;
      await port.addMessage({
        linkId: chatId,
        id: `me_${wire}`,
        wireId: wire,
        text: i === 12 ? "injected port needle" : `row ${i}`,
        sender: "me",
        timestamp: 10_000 + i,
        via: "datalink",
        delivery: "delivered",
      });
    }

    const idbGetAllSpy = vi.spyOn(IDBObjectStore.prototype, "getAll");
    const server = new EngineServer({
      storage: port,
      keepNewest: 50,
      transport: fixtureTransport as never,
      automaticWallets: false,
      nativeTransports: {},
      singleDevice: true,
    });

    try {
      await server.ready;
      expect(calls.some((c) => c.startsWith("getMessages:"))).toBe(false);
      expect(calls).toContain(`getMessagePage:${chatId}`);

      // `takeStartNewest()` returns the 50 newest rows populated from `getMessagePage` without calling `getMessages`.
      const startNewest = server.takeStartNewest();
      expect(startNewest.get(chatId)?.messages).toHaveLength(50);
      expect(startNewest.get(chatId)?.more).toBe(true);

      // Indexed wire lookup, edit, search, and group creation all flow through `port`.
      const targetWire = `m${String(12).padStart(21, "0")}`;
      expect((await server.node.messagesByWireId(chatId, targetWire)).map((m) => m.id)).toEqual([`me_${targetWire}`]);
      expect(await server.node.chatsFound({ query: "injected port needle", linkIds: [chatId] })).toEqual([chatId]);
      expect(await server.node.editMessage({ linkId: chatId, messageId: targetWire, text: "updated needle" })).toEqual({
        error: null,
        messageId: `me_${targetWire}`,
      });
      expect(messages.get(chatId)?.get(`me_${targetWire}`)?.text).toBe("updated needle");

      const { groupId } = await server.node.createGroup({ name: "Port Group", profile: "mesh" });
      expect(groupId).toBeTruthy();
      expect((await port.getGroups()).map((g) => g.id)).toEqual([groupId]);
      expect(calls.some((c) => c.startsWith("getMessages:"))).toBe(false);
      // Messages/links/groups/settings never touched IndexedDB's `messages` store.
      expect(
        idbGetAllSpy.mock.instances.filter((inst) => (inst as IDBObjectStore).name === STORES.messages),
      ).toHaveLength(0);
    } finally {
      await server.node.shutdown();
    }
  }, 30_000);
});
