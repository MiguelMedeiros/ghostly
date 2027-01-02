import "fake-indexeddb/auto";
import { IDBIndex, IDBObjectStore } from "fake-indexeddb";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CommunitySession, createIdentity, createLink, dhtFileId, identityFromSeedB64, readStatusCard, type GroupMessageFrame } from "@ghostly/core";
import { SEARCH_KEPT_MS } from "../src/engine/chatSearch";
import { db } from "../src/engine/db";
import { Groups, type GroupStore, type GroupsHost } from "../src/engine/groups";
import { GhostlyNode, UNRESOLVED_QUOTES_MAX } from "../src/engine/node";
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
  CommunitySeq,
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
  const groupFrames = new Map<string, Map<string, GroupMessageFrame>>();
  const communitySeqs = new Map<string, CommunitySeq>();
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
      if (live === null) { groupLive.delete(group.id); groupFrames.delete(group.id); }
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
    async getGroupFrames() {
      return new Map([...groupFrames].map(([id, rows]) => [id, [...rows.values()].map((f) => structuredClone(f))]));
    },
    async putGroupFrames(groupId, put, drop) {
      const rows = groupFrames.get(groupId) ?? new Map<string, GroupMessageFrame>();
      for (const id of drop) rows.delete(id);
      for (const f of put) rows.set(`${f.e}:${f.n}`, structuredClone(f));
      groupFrames.set(groupId, rows);
    },
    async getCommunitySeqs() {
      return new Map(communitySeqs);
    },
    async putCommunitySeq(groupId, seq) {
      communitySeqs.set(groupId, structuredClone(seq));
    },
    async getGroupsLeft() {
      return [];
    },
    async putGroupLeft() {},
    async deleteGroupLeft() {},
    async deleteGroup(groupId) {
      groups.delete(groupId);
      groupLive.delete(groupId);
      groupLight.delete(groupId);
      groupFrames.delete(groupId);
      communitySeqs.delete(groupId);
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
      expect((await db.getMessage(chatId, "me_100"))?.delivery).toBe("queued");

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

describe("state recovery across >1,024 / >2,000 rows without full-history scans", () => {
  it("preserves group @ mention and lastPeerMessageAt marks >1,024 rows back in both mesh Groups and Communities", async () => {
    await db.putSettings({ online: false, nick: "Bob", relays: [], iceServers: [], mints: [], mintsInitialized: true });
    const setupNode = new GhostlyNode(
      { onState: vi.fn(), onMessages: vi.fn(), onMessageChanges: vi.fn(), onCallSignal: vi.fn() },
      { transport: fixtureTransport as never, automaticWallets: false, nativeTransports: {}, singleDevice: true, apps: false },
    );
    await setupNode.start();
    const { groupId: meshId } = await setupNode.createGroup({ name: "Mesh 1.1k", profile: "mesh" });
    const { groupId: meshPeerFloodId } = await setupNode.createGroup({ name: "Mesh Peer Flood", profile: "mesh" });
    const { groupId: commId } = await setupNode.createGroup({ name: "Community 1.1k", profile: "community" });
    await setupNode.shutdown();

    const aliceKey = createIdentity().pubKeyZ32;
    const carolKey = createIdentity().pubKeyZ32;
    const seedRows: StoredMessage[] = [];

    // For `meshId` and `commId`: row 0 is a peer @ mention (`10_000`), row 1 is a plain peer line (`10_010`),
    // followed by 1,100 own messages (`10_020..21_010`) so BOTH `lastMentionAt` and `lastPeerMessageAt` sit >1,024 rows back.
    for (const gid of [meshId, commId]) {
      const linkId = `group:${gid}`;
      seedRows.push(
        {
          linkId,
          id: `${aliceKey}:0:1`,
          text: "hey @Bob check this",
          sender: "peer",
          member: aliceKey,
          mentioned: true,
          mentions: [{ key: "bob", offset: 4, length: 4 }],
          timestamp: 10_000,
          via: "datalink",
        },
        {
          linkId,
          id: `${carolKey}:0:1`,
          text: "plain peer follow-up",
          sender: "peer",
          member: carolKey,
          timestamp: 10_010,
          via: "datalink",
        },
      );
      for (let i = 0; i < 1_100; i++) {
        seedRows.push({
          linkId,
          id: `me:0:${i + 2}`,
          text: `own filler ${i}`,
          sender: "me",
          timestamp: 10_020 + i * 10,
          via: "datalink",
        });
      }
    }

    // For `meshPeerFloodId`: row 0 is Alice's @ mention (`10_000`), followed by 1,100 plain rows from Carol (`sender: "peer"`),
    // reproducing the exact review probe where `lastPeerMessage` is within 1,024 rows while `lastMentionMessage` is >1,024 rows back.
    const floodLink = `group:${meshPeerFloodId}`;
    seedRows.push({
      linkId: floodLink,
      id: `${aliceKey}:0:1`,
      text: "ping @Bob",
      sender: "peer",
      member: aliceKey,
      mentioned: true,
      mentions: [{ key: "bob", offset: 5, length: 4 }],
      timestamp: 10_000,
      via: "datalink",
    });
    for (let i = 0; i < 1_100; i++) {
      seedRows.push({
        linkId: floodLink,
        id: `${carolKey}:0:${i + 2}`,
        text: `carol chatter ${i}`,
        sender: "peer",
        member: carolKey,
        timestamp: 10_020 + i * 10,
        via: "datalink",
      });
    }

    await transact([STORES.messages], (stores) => {
      for (const row of seedRows) stores[STORES.messages].put(row);
    });

    // Clear `came` on the stored groups/live rows to simulate a pre-upgrade profile whose >1,100 rows have no persisted mark ids yet.
    const preGroups = await db.getGroups();
    for (const g of preGroups) {
      delete g.came;
      await db.putGroup(g, null);
    }

    const realStoreGetAll = IDBObjectStore.prototype.getAll;
    const messageGetAllCalls: unknown[][] = [];
    vi.spyOn(IDBObjectStore.prototype, "getAll").mockImplementation(function (this: IDBObjectStore, ...args) {
      if (this.name === STORES.messages) messageGetAllCalls.push(args);
      return realStoreGetAll.apply(this, args as [IDBKeyRange | IDBValidKey | null | undefined, number | undefined]);
    });
    const getMessagesSpy = vi.spyOn(db, "getMessages");

    // 1. Minimal `GroupStore` stub without `getMessage` (only `{ getFramedMessages, getMessageSummary, getMessagePage }`)
    //    pages backward via `getMessagePage` without calling `getMessages` and preserves both marks in mesh + community.
    const noopHost: GroupsHost = {
      sendOnLink: () => {},
      linkReady: () => false,
      edges: () => new Map(),
      openEdge: async () => "edge",
      closeEdge: async () => {},
      openEntry: async () => "entry",
      entries: () => new Map(),
      publish: async () => {},
      resolve: async () => null,
      edgeNick: () => undefined,
      storeMessage: async () => {},
      emit: () => {},
    };
    const minimalForbiddenGetMessages = vi.fn(async () => [] as StoredMessage[]);
    const snapshotGroups = await db.getGroups();
    const minimalGroupsMap = new Map(snapshotGroups.map((g) => [g.id, structuredClone(g)]));
    const minimalLiveMap = new Map<string, GroupLive>();
    const minimalStore: GroupStore = {
      getGroups: async () => [...minimalGroupsMap.values()].map((g) => structuredClone(g)),
      putGroup: async (g, row) => {
        minimalGroupsMap.set(g.id, structuredClone(g));
        if (row) minimalLiveMap.set(g.id, structuredClone(row));
        else if (row === null) minimalLiveMap.delete(g.id);
      },
      deleteGroup: async (id) => {
        minimalGroupsMap.delete(id);
        minimalLiveMap.delete(id);
      },
      getMessages: minimalForbiddenGetMessages,
      getGroupLive: async () => structuredClone(minimalLiveMap),
      putGroupLive: async (id, row) => {
        minimalLiveMap.set(id, structuredClone(row));
      },
      getFramedMessages: (linkId) => db.getFramedMessages(linkId),
      getMessageSummary: (linkId, options) => db.getMessageSummary(linkId, options),
      getMessagePage: (linkId, page) => db.getMessagePage(linkId, page),
    };
    const standaloneGroups = new Groups(noopHost, minimalStore);
    await standaloneGroups.load();
    expect(minimalForbiddenGetMessages).not.toHaveBeenCalled();
    const standaloneById = new Map(standaloneGroups.views().map((v) => [v.id, v]));
    expect(standaloneById.get(meshId)).toMatchObject({ lastMentionAt: 10_000, lastPeerMessageAt: 10_010 });
    expect(standaloneById.get(commId)).toMatchObject({ lastMentionAt: 10_000, lastPeerMessageAt: 10_010 });
    expect(standaloneById.get(meshPeerFloodId)).toMatchObject({
      lastMentionAt: 10_000,
      lastPeerMessageAt: 10_020 + 1_099 * 10,
    });
    await standaloneGroups.flush();

    // 2. Full `GhostlyNode` Boot 1 (unindexed `group.came`): backfills mark ids via `getMessagePage` and persists `group.came`.
    const node1 = new GhostlyNode(
      { onState: vi.fn(), onMessages: vi.fn(), onMessageChanges: vi.fn(), onCallSignal: vi.fn() },
      { transport: fixtureTransport as never, automaticWallets: false, nativeTransports: {}, singleDevice: true, apps: false },
    );
    try {
      await node1.start();
      expect(messageGetAllCalls).toHaveLength(0);
      expect(getMessagesSpy).not.toHaveBeenCalled();
      const views1 = new Map((node1.getState().groups ?? []).map((v) => [v.id, v]));
      expect(views1.get(meshId)).toMatchObject({ lastMentionAt: 10_000, lastPeerMessageAt: 10_010 });
      expect(views1.get(commId)).toMatchObject({ lastMentionAt: 10_000, lastPeerMessageAt: 10_010 });
      expect(views1.get(meshPeerFloodId)).toMatchObject({
        lastMentionAt: 10_000,
        lastPeerMessageAt: 10_020 + 1_099 * 10,
      });
    } finally {
      await node1.shutdown();
    }

    // 3. Full `GhostlyNode` Boot 2 (steady-state `group.came.scanned === true`): reads only 1 page (256 rows) per group
    //    and resolves deep `mentionId` / `peerId` via O(log N) `db.getMessage` point lookups.
    const pageSpy = vi.spyOn(db, "getMessagePage");
    const pointSpy = vi.spyOn(db, "getMessage");
    const node2 = new GhostlyNode(
      { onState: vi.fn(), onMessages: vi.fn(), onMessageChanges: vi.fn(), onCallSignal: vi.fn() },
      { transport: fixtureTransport as never, automaticWallets: false, nativeTransports: {}, singleDevice: true, apps: false },
    );
    try {
      await node2.start();
      expect(messageGetAllCalls).toHaveLength(0);
      expect(getMessagesSpy).not.toHaveBeenCalled();
      for (const gid of [meshId, commId, meshPeerFloodId]) {
        // Only `{ limit: 1 }` (`settleHistory`) + `{ limit: 256 }` (`GROUP_BOOT_WINDOW`), zero backward `before` pages!
        expect(pageSpy.mock.calls.filter(([l]) => l === `group:${gid}`)).toHaveLength(2);
        expect(pageSpy.mock.calls.filter(([l, q]) => l === `group:${gid}` && q.before !== undefined)).toHaveLength(0);
      }
      expect(pointSpy).toHaveBeenCalledWith(`group:${meshId}`, `${aliceKey}:0:1`);
      expect(pointSpy).toHaveBeenCalledWith(`group:${commId}`, `${aliceKey}:0:1`);
      const views2 = new Map((node2.getState().groups ?? []).map((v) => [v.id, v]));
      expect(views2.get(meshId)).toMatchObject({ lastMentionAt: 10_000, lastPeerMessageAt: 10_010 });
      expect(views2.get(commId)).toMatchObject({ lastMentionAt: 10_000, lastPeerMessageAt: 10_010 });
      expect(views2.get(meshPeerFloodId)).toMatchObject({
        lastMentionAt: 10_000,
        lastPeerMessageAt: 10_020 + 1_099 * 10,
      });
    } finally {
      await node2.shutdown();
    }
  }, 45_000);

  it("transitions sending messages >1,024 rows back to queued at boot in a 2,000-row chat on both backfill and steady-state boots", async () => {
    const invitation = createLink();
    const chatId = "chat-outbox-2k";
    await db.putSettings({ online: false, nick: "Me", relays: [], iceServers: [], mints: [], mintsInitialized: true });
    await db.putLink({
      ...invitation.mine,
      id: chatId,
      profile: "paired-chat/1",
      participationSeed: createIdentity().seedB64,
      createdAt: 1,
      pairedPeerKey: createIdentity().pubKeyZ32,
      peerTrust: { version: 1 },
    });

    const baseTs = Date.now() - 1_800_000;
    const rows: StoredMessage[] = [];
    for (let i = 0; i < 2_000; i++) {
      const wire = `o${String(i).padStart(21, "0")}`;
      if (i === 100) {
        rows.push({
          linkId: chatId,
          id: `me_${wire}`,
          wireId: wire,
          text: "interrupted send at row 100",
          sender: "me",
          timestamp: baseTs + i * 100,
          via: "datalink",
          delivery: "sending",
        });
      } else {
        rows.push({
          linkId: chatId,
          id: i % 2 === 0 ? `peer_${wire}` : `me_${wire}`,
          wireId: wire,
          text: `line ${i}`,
          sender: i % 2 === 0 ? "peer" : "me",
          timestamp: baseTs + i * 100,
          via: "datalink",
          ...(i % 2 === 1 && { delivery: "delivered" as const }),
        });
      }
    }
    await transact([STORES.messages], (stores) => {
      for (const r of rows) stores[STORES.messages].put(r);
    });

    const targetId = `me_o${String(100).padStart(21, "0")}`;
    const steadyTargetId = `me_o${String(151).padStart(21, "0")}`;

    const realStoreGetAll = IDBObjectStore.prototype.getAll;
    const messageGetAllCalls: unknown[][] = [];
    vi.spyOn(IDBObjectStore.prototype, "getAll").mockImplementation(function (this: IDBObjectStore, ...args) {
      if (this.name === STORES.messages) messageGetAllCalls.push(args);
      return realStoreGetAll.apply(this, args as [IDBKeyRange | IDBValidKey | null | undefined, number | undefined]);
    });
    const getMessagesSpy = vi.spyOn(db, "getMessages");

    // Boot 1 (unindexed `StoredLink`): backfills `pendingOutbox` and transitions `targetId` at row 100 from `sending` to `queued`.
    const node1 = new GhostlyNode(
      { onState: vi.fn(), onMessages: vi.fn(), onMessageChanges: vi.fn(), onCallSignal: vi.fn() },
      { transport: fixtureTransport as never, automaticWallets: false, nativeTransports: {}, singleDevice: true, apps: false },
    );
    try {
      await node1.start();
      expect(messageGetAllCalls).toHaveLength(0);
      expect(getMessagesSpy).not.toHaveBeenCalled();
      const recovered = await db.getMessage(chatId, targetId);
      expect(recovered?.delivery).toBe("queued");
      expect(recovered?.deliveryError).toContain("Not confirmed before the app closed");
      const savedLink = (await db.getLinks()).find((l) => l.id === chatId);
      expect(savedLink?.bootIndexed).toBe(1);
      expect(savedLink?.pendingOutbox).toContain(targetId);
    } finally {
      await node1.shutdown();
    }

    // Simulate a steady-state crash (`bootIndexed: 1` already set) where `steadyTargetId` at row 151 was left `sending`
    // and recorded in `pendingOutbox`: Boot 2 must read only ONE 256-row page and still recover `steadyTargetId` to `queued`!
    await db.patchMessage(chatId, steadyTargetId, () => ({ delivery: "sending", deliveryError: undefined }));
    const savedBefore2 = (await db.getLinks()).find((l) => l.id === chatId)!;
    await db.patchLink(chatId, { pendingOutbox: [...(savedBefore2.pendingOutbox ?? []), steadyTargetId] });

    const pageSpy = vi.spyOn(db, "getMessagePage");
    const node2 = new GhostlyNode(
      { onState: vi.fn(), onMessages: vi.fn(), onMessageChanges: vi.fn(), onCallSignal: vi.fn() },
      { transport: fixtureTransport as never, automaticWallets: false, nativeTransports: {}, singleDevice: true, apps: false },
    );
    try {
      await node2.start();
      expect(messageGetAllCalls).toHaveLength(0);
      expect(getMessagesSpy).not.toHaveBeenCalled();
      // Only `{ limit: 1 }` (initial chat-list sort) + `{ limit: 256 }` (`restoreChat` tip window), zero backward `before` pages!
      expect(pageSpy.mock.calls.filter(([l]) => l === chatId)).toHaveLength(2);
      expect(pageSpy.mock.calls.filter(([l, q]) => l === chatId && q.before !== undefined)).toHaveLength(0);
      const recovered2 = await db.getMessage(chatId, steadyTargetId);
      expect(recovered2?.delivery).toBe("queued");
      expect(recovered2?.deliveryError).toContain("Not confirmed before the app closed");
    } finally {
      await node2.shutdown();
    }
  }, 45_000);

  it("clears unresolved reply quotes >256 rows back after restart on delete-for-everyone in both 1:1 chats and groups", async () => {
    const invitation = createLink();
    const chatId = "chat-unresolved-2k";
    const GONE = "G".repeat(22);
    const GROUP_GONE = "H".repeat(22);
    await db.putSettings({ online: false, nick: "Me", relays: [], iceServers: [], mints: [], mintsInitialized: true });
    await db.putLink({
      ...invitation.mine,
      id: chatId,
      profile: "paired-chat/1",
      participationSeed: createIdentity().seedB64,
      createdAt: 1,
      pairedPeerKey: createIdentity().pubKeyZ32,
      peerTrust: { version: 1 },
    });

    const setupNode = new GhostlyNode(
      { onState: vi.fn(), onMessages: vi.fn(), onMessageChanges: vi.fn(), onCallSignal: vi.fn() },
      { transport: fixtureTransport as never, automaticWallets: false, nativeTransports: {}, singleDevice: true, apps: false },
    );
    await setupNode.start();
    const { groupId } = await setupNode.createGroup({ name: "Quote Sweep Group", profile: "mesh" });
    await setupNode.shutdown();

    const baseTs = Date.now() - 1_800_000;
    const rows: StoredMessage[] = [];
    for (let i = 0; i < 2_000; i++) {
      const wire = `u${String(i).padStart(21, "0")}`;
      rows.push({
        linkId: chatId,
        id: `peer_${wire}`,
        wireId: wire,
        text: i === 100 ? "replying to unarrived message" : `peer line ${i}`,
        sender: "peer",
        timestamp: baseTs + i * 100,
        via: "datalink",
        ...(i === 100 && {
          replyTo: { id: GONE, snippet: "the words they deleted", from: "peer" as const },
        }),
      });
    }
    const groupLink = `group:${groupId}`;
    const peerMember = createIdentity().pubKeyZ32;
    for (let i = 0; i < 500; i++) {
      rows.push({
        linkId: groupLink,
        id: `${peerMember}:0:${i + 1}`,
        text: i === 20 ? "group reply to unarrived message" : `group line ${i}`,
        sender: "peer",
        member: peerMember,
        timestamp: baseTs + i * 100,
        via: "datalink",
        ...(i === 20 && {
          replyTo: { id: GROUP_GONE, snippet: "group words they deleted", from: "peer" as const },
        }),
      });
    }
    await transact([STORES.messages], (stores) => {
      for (const r of rows) stores[STORES.messages].put(r);
    });

    const chatReplyId = `peer_u${String(100).padStart(21, "0")}`;
    const groupReplyId = `${peerMember}:0:21`;

    const realStoreGetAll = IDBObjectStore.prototype.getAll;
    const messageGetAllCalls: unknown[][] = [];
    vi.spyOn(IDBObjectStore.prototype, "getAll").mockImplementation(function (this: IDBObjectStore, ...args) {
      if (this.name === STORES.messages) messageGetAllCalls.push(args);
      return realStoreGetAll.apply(this, args as [IDBKeyRange | IDBValidKey | null | undefined, number | undefined]);
    });
    const getMessagesSpy = vi.spyOn(db, "getMessages");

    // Boot 1 backfills `unresolvedQuotes` on `StoredLink`, then shuts down cleanly.
    const node1 = new GhostlyNode(
      { onState: vi.fn(), onMessages: vi.fn(), onMessageChanges: vi.fn(), onCallSignal: vi.fn() },
      { transport: fixtureTransport as never, automaticWallets: false, nativeTransports: {}, singleDevice: true, apps: false },
    );
    await node1.start();
    await node1.shutdown();

    // Boot 2 starts with `bootIndexed: 1` (reading only the 256-row tip window of `chatId`) and still clears both deep unresolved quotes!
    const pageSpy = vi.spyOn(db, "getMessagePage");
    const node2 = new GhostlyNode(
      { onState: vi.fn(), onMessages: vi.fn(), onMessageChanges: vi.fn(), onCallSignal: vi.fn() },
      { transport: fixtureTransport as never, automaticWallets: false, nativeTransports: {}, singleDevice: true, apps: false },
    );
    try {
      await node2.start();
      // Only `{ limit: 1 }` (initial chat-list sort) + `{ limit: 256 }` (`restoreChat` tip window), zero backward `before` pages!
      expect(pageSpy.mock.calls.filter(([l]) => l === chatId)).toHaveLength(2);
      expect(pageSpy.mock.calls.filter(([l, q]) => l === chatId && q.before !== undefined)).toHaveLength(0);

      const internals = node2 as unknown as {
        forgetQuotes(linkId: string, removed: ReadonlyMap<string, string>): Promise<string[]>;
      };
      pageSpy.mockClear();
      const clearedChat = await internals.forgetQuotes(chatId, new Map([[`peer_${GONE}`, GONE]]));
      // Non-overflowed scope resolves directly from `unresolvedQuotes` with zero `getMessagePage` calls.
      expect(pageSpy.mock.calls.filter(([l]) => l === chatId)).toHaveLength(0);
      expect(clearedChat).toEqual([chatReplyId]);
      expect((await db.getMessage(chatId, chatReplyId))?.replyTo).toMatchObject({
        id: GONE,
        snippet: "",
        messageId: `peer_${GONE}`,
      });

      const clearedGroup = await internals.forgetQuotes(groupLink, new Map([[GROUP_GONE, GROUP_GONE]]));
      expect(clearedGroup).toEqual([groupReplyId]);
      expect((await db.getMessage(groupLink, groupReplyId))?.replyTo).toMatchObject({
        id: GROUP_GONE,
        snippet: "",
        messageId: GROUP_GONE,
      });

      expect(messageGetAllCalls).toHaveLength(0);
      expect(getMessagesSpy).not.toHaveBeenCalled();
    } finally {
      await node2.shutdown();
    }
  }, 45_000);

  it("backfills pendingEdits once on pre-upgrade StoredLinks (>256 rows back) and keeps subsequent boots O(window)", async () => {
    const invitation = createLink();
    const chatId = "chat-upgrade-edits-2k";
    const EDIT_WIRE = "E".repeat(22);
    await db.putSettings({ online: false, nick: "Me", relays: [], iceServers: [], mints: [], mintsInitialized: true });
    // Pre-upgrade `StoredLink`: both `bootIndexed` and `pendingEdits` are `undefined`.
    await db.putLink({
      ...invitation.mine,
      id: chatId,
      profile: "paired-chat/1",
      participationSeed: createIdentity().seedB64,
      createdAt: 1,
      pairedPeerKey: createIdentity().pubKeyZ32,
      peerTrust: { version: 1 },
    });

    const baseTs = Date.now() - 1_800_000;
    const rows: StoredMessage[] = [];
    for (let i = 0; i < 2_000; i++) {
      const wire = i === 100 ? EDIT_WIRE : `e${String(i).padStart(21, "0")}`;
      rows.push({
        linkId: chatId,
        id: i === 100 ? `me_${EDIT_WIRE}` : `peer_${wire}`,
        wireId: wire,
        text: i === 100 ? "pre-upgrade pending edit text" : `filler ${i}`,
        sender: i === 100 ? "me" : "peer",
        timestamp: baseTs + i * 100,
        via: "datalink",
        ...(i === 100 && {
          delivery: "delivered" as const,
          edit: {
            seq: 1,
            at: baseTs + 10_500,
            history: [{ text: "original text", at: baseTs + 10_000 }],
            pending: true as const,
          },
        }),
      });
    }
    await transact([STORES.messages], (stores) => {
      for (const r of rows) stores[STORES.messages].put(r);
    });

    const getMessagesSpy = vi.spyOn(db, "getMessages");

    // First boot after upgrade: backfills `pendingEdits: ["me_" + EDIT_WIRE]` and sets `bootIndexed: 1`.
    const node1 = new GhostlyNode(
      { onState: vi.fn(), onMessages: vi.fn(), onMessageChanges: vi.fn(), onCallSignal: vi.fn() },
      { transport: fixtureTransport as never, automaticWallets: false, nativeTransports: {}, singleDevice: true, apps: false },
    );
    await node1.start();
    const afterBoot1 = (await db.getLinks()).find((l) => l.id === chatId);
    expect(afterBoot1?.bootIndexed).toBe(1);
    expect(afterBoot1?.pendingEdits).toEqual([`me_${EDIT_WIRE}`]);
    await node1.shutdown();

    // Second boot: reads only ONE 256-row page and loads `me_${EDIT_WIRE}` via `getMessagesById`, delivering the edit when live!
    const pageSpy = vi.spyOn(db, "getMessagePage");
    const node2 = new GhostlyNode(
      { onState: vi.fn(), onMessages: vi.fn(), onMessageChanges: vi.fn(), onCallSignal: vi.fn() },
      { transport: fixtureTransport as never, automaticWallets: false, nativeTransports: {}, singleDevice: true, apps: false },
    );
    try {
      await node2.start();
      // Only `{ limit: 1 }` (initial chat-list sort) + `{ limit: 256 }` (`restoreChat` tip window), zero backward `before` pages!
      expect(pageSpy.mock.calls.filter(([l]) => l === chatId)).toHaveLength(2);
      expect(pageSpy.mock.calls.filter(([l, q]) => l === chatId && q.before !== undefined)).toHaveLength(0);

      const sentEdits: unknown[] = [];
      const internals = node2 as unknown as {
        links: Map<string, { link?: unknown }>;
        editsFor(linkId: string): { reopened(): void; flush(): Promise<void> };
      };
      internals.links.get(chatId)!.link = {
        supportsEdits: true,
        isDataLinkOpen: true,
        textDelivery: "datalink",
        depart: () => {},
        stop: async () => {},
        sendEdit: async (edit: unknown) => {
          sentEdits.push(edit);
          return null;
        },
      };
      internals.editsFor(chatId).reopened();
      await internals.editsFor(chatId).flush();
      internals.links.get(chatId)!.link = undefined;

      expect(sentEdits).toEqual([
        expect.objectContaining({
          id: EDIT_WIRE,
          e: 1,
          m: "pre-upgrade pending edit text",
        }),
      ]);
      expect(getMessagesSpy).not.toHaveBeenCalled();
    } finally {
      await node2.shutdown();
    }
  }, 45_000);

  it("caps persisted unresolvedQuotes at UNRESOLVED_QUOTES_MAX and keeps GroupLive tiny across 3,000 unresolved replies", async () => {
    const invitation = createLink();
    const chatId = "chat-unresolved-3k";
    await db.putSettings({ online: false, nick: "Me", relays: [], iceServers: [], mints: [], mintsInitialized: true });
    await db.putLink({
      ...invitation.mine,
      id: chatId,
      profile: "paired-chat/1",
      participationSeed: createIdentity().seedB64,
      createdAt: 1,
      pairedPeerKey: createIdentity().pubKeyZ32,
      peerTrust: { version: 1 },
    });

    const setupNode = new GhostlyNode(
      { onState: vi.fn(), onMessages: vi.fn(), onMessageChanges: vi.fn(), onCallSignal: vi.fn() },
      { transport: fixtureTransport as never, automaticWallets: false, nativeTransports: {}, singleDevice: true, apps: false },
    );
    await setupNode.start();
    const { groupId } = await setupNode.createGroup({ name: "3k Quotes Mesh", profile: "mesh" });
    await setupNode.shutdown();

    const baseTs = Date.now() - 3_600_000;
    const groupLink = `group:${groupId}`;
    const peerMember = createIdentity().pubKeyZ32;
    const seedRows: StoredMessage[] = [];

    for (let i = 0; i < 3_000; i++) {
      const chatWire = `cq${String(i).padStart(20, "0")}`;
      const chatTarget = `ct${String(i).padStart(20, "0")}`;
      seedRows.push({
        linkId: chatId,
        id: `peer_${chatWire}`,
        wireId: chatWire,
        text: `chat reply ${i}`,
        sender: "peer",
        timestamp: baseTs + i * 10,
        via: "datalink",
        replyTo: { id: chatTarget, snippet: `pre-join chat line ${i}`, from: "peer" },
      });

      const groupTarget = `gt${String(i).padStart(20, "0")}`;
      seedRows.push({
        linkId: groupLink,
        id: `${peerMember}:0:${i + 1}`,
        text: `group reply ${i}`,
        sender: "peer",
        member: peerMember,
        timestamp: baseTs + i * 10,
        via: "datalink",
        replyTo: { id: groupTarget, snippet: `pre-join group line ${i}`, from: "peer" },
      });
    }

    await transact([STORES.messages], (stores) => {
      for (const r of seedRows) stores[STORES.messages].put(r);
    });

    const getMessagesSpy = vi.spyOn(db, "getMessages");

    // 1. Index the 3,000-reply mesh group via `forgetQuotes`, append 20 live 1:1 unresolved replies, and shut down.
    const node1 = new GhostlyNode(
      { onState: vi.fn(), onMessages: vi.fn(), onMessageChanges: vi.fn(), onCallSignal: vi.fn() },
      { transport: fixtureTransport as never, automaticWallets: false, nativeTransports: {}, singleDevice: true, apps: false },
    );
    try {
      await node1.start();
      const internals1 = node1 as unknown as {
        forgetQuotes(linkId: string, removed: ReadonlyMap<string, string>): Promise<string[]>;
        storeMessage(message: StoredMessage): Promise<boolean>;
      };
      await internals1.forgetQuotes(groupLink, new Map([["nonexistent-ref", "nonexistent-ref"]]));
      for (let extra = 0; extra < 20; extra++) {
        const idx = 3_000 + extra;
        const wire = `cq${String(idx).padStart(20, "0")}`;
        const target = `ct${String(idx).padStart(20, "0")}`;
        await internals1.storeMessage({
          linkId: chatId,
          id: `peer_${wire}`,
          wireId: wire,
          text: `live reply ${idx}`,
          sender: "peer",
          timestamp: baseTs + idx * 10,
          via: "datalink",
          replyTo: { id: target, snippet: `live pre-join ${idx}`, from: "peer" },
        });
      }
    } finally {
      await node1.shutdown();
    }

    // `GroupLive` has NO `unresolvedQuotes` and stays a few hundred bytes (< 1.5 KB instead of 266 KB!).
    const liveRow = (await db.getGroupLive()).get(groupId);
    expect(liveRow).toBeDefined();
    expect(liveRow?.came && "unresolvedQuotes" in liveRow.came).toBeFalsy();
    expect(JSON.stringify(liveRow).length).toBeLessThan(1_500);

    // `GroupLight` holds the bounded `UNRESOLVED_QUOTES_MAX` (500) newest group unresolved quotes.
    const lightRow = (await db.getGroupLight()).get(groupId);
    expect(lightRow?.quotesIndexed).toBe(true);
    const groupQuoteIds = Object.values(lightRow?.unresolvedQuotes ?? {}).flat();
    expect(groupQuoteIds).toHaveLength(UNRESOLVED_QUOTES_MAX);
    expect(groupQuoteIds[0]).toBe(`${peerMember}:0:${3_000 - UNRESOLVED_QUOTES_MAX + 1}`);
    expect(groupQuoteIds[groupQuoteIds.length - 1]).toBe(`${peerMember}:0:3000`);
    expect(JSON.stringify(lightRow).length).toBeLessThan(55_000);

    // `StoredLink` holds the bounded `UNRESOLVED_QUOTES_MAX` (500) newest 1:1 unresolved quotes (evicting the oldest 2,520).
    const savedLink = (await db.getLinks()).find((l) => l.id === chatId)!;
    const chatQuoteIds = Object.values(savedLink.unresolvedQuotes ?? {}).flat();
    expect(chatQuoteIds).toHaveLength(UNRESOLVED_QUOTES_MAX);
    expect(chatQuoteIds[0]).toBe(`peer_cq${String(3_020 - UNRESOLVED_QUOTES_MAX).padStart(20, "0")}`);
    expect(chatQuoteIds[chatQuoteIds.length - 1]).toBe(`peer_cq${String(3_019).padStart(20, "0")}`);
    expect(JSON.stringify(savedLink.unresolvedQuotes).length).toBeLessThan(55_000);

    // 2. Restart `node2`, send 3 group messages, and prove `putGroupLive` stays ~2 KB (3 signed `sent` frames, zero `unresolvedQuotes`, vs 267 KB before) and `putGroupLight` is untouched!
    const putLiveSizes: number[] = [];
    const realPutLive = db.putGroupLive.bind(db);
    vi.spyOn(db, "putGroupLive").mockImplementation((id, live) => {
      if (id === groupId) {
        expect(live.came && "unresolvedQuotes" in live.came).toBeFalsy();
        putLiveSizes.push(JSON.stringify(live).length);
      }
      return realPutLive(id, live);
    });
    const putLightSpy = vi.spyOn(db, "putGroupLight");

    const node2 = new GhostlyNode(
      { onState: vi.fn(), onMessages: vi.fn(), onMessageChanges: vi.fn(), onCallSignal: vi.fn() },
      { transport: fixtureTransport as never, automaticWallets: false, nativeTransports: {}, singleDevice: true, apps: false },
    );
    try {
      await node2.start();
      putLiveSizes.length = 0;
      putLightSpy.mockClear();

      for (let n = 0; n < 3; n++) {
        expect((await node2.sendGroupMessage({ groupId, text: `hello after 3k ${n}` })).error).toBeNull();
      }
      await (node2 as unknown as { groups: Groups }).groups.flush();

      expect(putLiveSizes.length).toBeGreaterThan(0);
      for (const bytes of putLiveSizes) expect(bytes).toBeLessThan(4_000);
      expect(putLightSpy).not.toHaveBeenCalled();

      // Overflowed scope pages via `getMessagePage` (still zero `getMessages` / `getAll` calls) and clears the quote.
      const pageSpy = vi.spyOn(db, "getMessagePage");
      const internals2 = node2 as unknown as {
        forgetQuotes(linkId: string, removed: ReadonlyMap<string, string>): Promise<string[]>;
      };
      const newestGroupTarget = `gt${String(2_999).padStart(20, "0")}`;
      expect(await internals2.forgetQuotes(groupLink, new Map([[newestGroupTarget, newestGroupTarget]]))).toEqual([
        `${peerMember}:0:3000`,
      ]);
      expect(pageSpy.mock.calls.filter(([l]) => l === groupLink).length).toBeGreaterThan(0);

      const newestChatTarget = `ct${String(3_019).padStart(20, "0")}`;
      expect(await internals2.forgetQuotes(chatId, new Map([[`peer_${newestChatTarget}`, newestChatTarget]]))).toEqual([
        `peer_cq${String(3_019).padStart(20, "0")}`,
      ]);
      expect(getMessagesSpy).not.toHaveBeenCalled();
    } finally {
      await node2.shutdown();
    }
  }, 45_000);

  it("clears evicted oldest unresolved quotes past 500 on delete-for-everyone both live and after restart while keeping stored maps <55 KB", async () => {
    const chatLiveId = "chat-overflow-live-700";
    const chatRestartId = "chat-overflow-restart-700";
    const chatSharedRefId = "chat-overflow-shared-700";
    const chatBothUnresolvedId = "chat-overflow-both-unresolved-700";
    const chatLateResolvedId = "chat-overflow-late-resolved-700";
    const LIVE_GONE = "L".repeat(22);
    const GONE = "X".repeat(22);
    const GROUP_GONE = "Y".repeat(22);
    const SHARED_GONE = "Z".repeat(22);
    const BOTH_REF = "M".repeat(22);
    const LATE_REF = "N".repeat(22);

    await db.putSettings({ online: false, nick: "Me", relays: [], iceServers: [], mints: [], mintsInitialized: true });
    for (const cid of [chatLiveId, chatRestartId, chatSharedRefId, chatBothUnresolvedId, chatLateResolvedId]) {
      const inv = createLink();
      await db.putLink({
        ...inv.mine,
        id: cid,
        profile: "paired-chat/1",
        participationSeed: createIdentity().seedB64,
        createdAt: 1,
        pairedPeerKey: createIdentity().pubKeyZ32,
        peerTrust: { version: 1 },
      });
    }

    const setupNode = new GhostlyNode(
      { onState: vi.fn(), onMessages: vi.fn(), onMessageChanges: vi.fn(), onCallSignal: vi.fn() },
      { transport: fixtureTransport as never, automaticWallets: false, nativeTransports: {}, singleDevice: true, apps: false },
    );
    await setupNode.start();
    const { groupId } = await setupNode.createGroup({ name: "Overflow 700 Group", profile: "mesh" });
    await setupNode.shutdown();

    const baseTs = Date.now() - 1_800_000;
    const groupLink = `group:${groupId}`;
    const peerMember = createIdentity().pubKeyZ32;
    const seedRows: StoredMessage[] = [];

    for (let i = 0; i < 700; i++) {
      const rWire = `rw${String(i).padStart(20, "0")}`;
      const rTarget = i === 0 ? GONE : `rt${String(i).padStart(20, "0")}`;
      seedRows.push({
        linkId: chatRestartId,
        id: `peer_${rWire}`,
        wireId: rWire,
        text: `restart reply ${i}`,
        sender: "peer",
        timestamp: baseTs + i * 10,
        via: "datalink",
        replyTo: { id: rTarget, snippet: i === 0 ? "the words they deleted" : `line ${i}`, from: "peer" },
      });

      const sWire = `sw${String(i).padStart(20, "0")}`;
      seedRows.push({
        linkId: chatSharedRefId,
        id: `peer_${sWire}`,
        wireId: sWire,
        text: `shared reply ${i}`,
        sender: "peer",
        timestamp: baseTs + i * 10,
        via: "datalink",
        replyTo: { id: SHARED_GONE, snippet: "shared deleted words", from: "peer" },
      });

      // Probe (a): rows 0 (evicted) and 699 (in the 500 map) both quote `BOTH_REF` without `messageId`; rows 1..698 quote unique refs.
      const bWire = `bw${String(i).padStart(20, "0")}`;
      const bTarget = i === 0 || i === 699 ? BOTH_REF : `bt${String(i).padStart(20, "0")}`;
      seedRows.push({
        linkId: chatBothUnresolvedId,
        id: `peer_${bWire}`,
        wireId: bWire,
        text: `both unresolved ${i}`,
        sender: "peer",
        timestamp: baseTs + i * 10,
        via: "datalink",
        replyTo: { id: bTarget, snippet: i === 0 || i === 699 ? "both unresolved deleted words" : `bline ${i}`, from: "peer" },
      });

      // Probe (b): row 0 quotes `LATE_REF` without `messageId` (evicted), row 699 quotes `LATE_REF` WITH `messageId` (indexed); rows 1..698 quote unique unarrived refs.
      const mWire = `mw${String(i).padStart(20, "0")}`;
      const mTarget = i === 0 || i === 699 ? LATE_REF : `mt${String(i).padStart(20, "0")}`;
      seedRows.push({
        linkId: chatLateResolvedId,
        id: `peer_${mWire}`,
        wireId: mWire,
        text: `mixed resolved ${i}`,
        sender: "peer",
        timestamp: baseTs + i * 10,
        via: "datalink",
        replyTo: {
          id: mTarget,
          snippet: i === 0 || i === 699 ? "late target deleted words" : `mline ${i}`,
          from: "peer",
          ...(i === 699 && { messageId: `peer_${LATE_REF}` }),
        },
      });

      const gTarget = i === 0 ? GROUP_GONE : `gt${String(i).padStart(20, "0")}`;
      seedRows.push({
        linkId: groupLink,
        id: `${peerMember}:0:${i + 1}`,
        text: `group reply ${i}`,
        sender: "peer",
        member: peerMember,
        timestamp: baseTs + i * 10,
        via: "datalink",
        replyTo: { id: gTarget, snippet: i === 0 ? "group words they deleted" : `gline ${i}`, from: "peer" },
      });
    }

    await transact([STORES.messages], (stores) => {
      for (const r of seedRows) stores[STORES.messages].put(r);
    });

    const realStoreGetAll = IDBObjectStore.prototype.getAll;
    const messageGetAllCalls: unknown[][] = [];
    vi.spyOn(IDBObjectStore.prototype, "getAll").mockImplementation(function (this: IDBObjectStore, ...args) {
      if (this.name === STORES.messages) messageGetAllCalls.push(args);
      return realStoreGetAll.apply(this, args as [IDBKeyRange | IDBValidKey | null | undefined, number | undefined]);
    });
    const getMessagesSpy = vi.spyOn(db, "getMessages");

    // 1. Live (without restart): receive 700 unresolved replies in `chatLiveId` (evicting row 0 quoting `LIVE_GONE`),
    //    then `forgetQuotes` must still clear row 0's snippet via the overflow `getMessagePage` fallback!
    const node1 = new GhostlyNode(
      { onState: vi.fn(), onMessages: vi.fn(), onMessageChanges: vi.fn(), onCallSignal: vi.fn() },
      { transport: fixtureTransport as never, automaticWallets: false, nativeTransports: {}, singleDevice: true, apps: false },
    );
    try {
      await node1.start();
      const internals1 = node1 as unknown as {
        forgetQuotes(linkId: string, removed: ReadonlyMap<string, string>): Promise<string[]>;
        storeMessage(message: StoredMessage): Promise<boolean>;
      };
      for (let i = 0; i < 700; i++) {
        const lWire = `lw${String(i).padStart(20, "0")}`;
        const lTarget = i === 0 ? LIVE_GONE : `lt${String(i).padStart(20, "0")}`;
        await internals1.storeMessage({
          linkId: chatLiveId,
          id: `peer_${lWire}`,
          wireId: lWire,
          text: `live reply ${i}`,
          sender: "peer",
          timestamp: baseTs + i * 10,
          via: "datalink",
          replyTo: { id: lTarget, snippet: i === 0 ? "live deleted words" : `live ${i}`, from: "peer" },
        });
      }
      const oldestLiveId = `peer_lw${String(0).padStart(20, "0")}`;
      expect(await internals1.forgetQuotes(chatLiveId, new Map([[`peer_${LIVE_GONE}`, LIVE_GONE]]))).toEqual([oldestLiveId]);
      expect((await db.getMessage(chatLiveId, oldestLiveId))?.replyTo).toMatchObject({
        id: LIVE_GONE,
        snippet: "",
        messageId: `peer_${LIVE_GONE}`,
      });

      // Index the 700-reply group once before shutting down so Boot 2 exercises persisted `GroupLight.unresolvedQuotesOverflowed`.
      await internals1.forgetQuotes(groupLink, new Map([["unused-ref", "unused-ref"]]));
    } finally {
      await node1.shutdown();
    }

    // Verify all stored maps stay strictly bounded at `UNRESOLVED_QUOTES_MAX` (<55 KB) with `unresolvedQuotesOverflowed: true`.
    const linksAfter1 = new Map((await db.getLinks()).map((l) => [l.id, l]));
    for (const cid of [chatLiveId, chatRestartId, chatSharedRefId, chatBothUnresolvedId, chatLateResolvedId]) {
      const link = linksAfter1.get(cid)!;
      expect(link.unresolvedQuotesOverflowed).toBe(true);
      expect(Object.values(link.unresolvedQuotes ?? {}).flat()).toHaveLength(UNRESOLVED_QUOTES_MAX);
      expect(JSON.stringify(link.unresolvedQuotes).length).toBeLessThan(55_000);
    }
    const liveAfter1 = (await db.getGroupLive()).get(groupId);
    expect(liveAfter1?.came && "unresolvedQuotes" in liveAfter1.came).toBeFalsy();
    const persistedGroupQuotes = (await db.getGroupLight()).get(groupId) ?? (await db.getGroups()).find((g) => g.id === groupId)!;
    expect(persistedGroupQuotes.unresolvedQuotesOverflowed).toBe(true);
    expect(Object.values(persistedGroupQuotes.unresolvedQuotes ?? {}).flat()).toHaveLength(UNRESOLVED_QUOTES_MAX);
    expect(JSON.stringify(persistedGroupQuotes.unresolvedQuotes).length).toBeLessThan(55_000);

    // 2. After restart: `forgetQuotes` clears evicted oldest replies (`GONE`, `GROUP_GONE`, and all 700 `SHARED_GONE` replies)!
    const node2 = new GhostlyNode(
      { onState: vi.fn(), onMessages: vi.fn(), onMessageChanges: vi.fn(), onCallSignal: vi.fn() },
      { transport: fixtureTransport as never, automaticWallets: false, nativeTransports: {}, singleDevice: true, apps: false },
    );
    try {
      await node2.start();
      const internals2 = node2 as unknown as {
        forgetQuotes(linkId: string, removed: ReadonlyMap<string, string>): Promise<string[]>;
      };

      const oldestRestartId = `peer_rw${String(0).padStart(20, "0")}`;
      expect(await internals2.forgetQuotes(chatRestartId, new Map([[`peer_${GONE}`, GONE]]))).toEqual([oldestRestartId]);
      expect((await db.getMessage(chatRestartId, oldestRestartId))?.replyTo).toMatchObject({
        id: GONE,
        snippet: "",
        messageId: `peer_${GONE}`,
      });

      const oldestGroupId = `${peerMember}:0:1`;
      expect(await internals2.forgetQuotes(groupLink, new Map([[GROUP_GONE, GROUP_GONE]]))).toEqual([oldestGroupId]);
      expect((await db.getMessage(groupLink, oldestGroupId))?.replyTo).toMatchObject({
        id: GROUP_GONE,
        snippet: "",
        messageId: GROUP_GONE,
      });

      const clearedShared = await internals2.forgetQuotes(chatSharedRefId, new Map([[`peer_${SHARED_GONE}`, SHARED_GONE]]));
      expect(clearedShared).toHaveLength(700);
      expect((await db.getMessage(chatSharedRefId, `peer_sw${String(0).padStart(20, "0")}`))?.replyTo).toMatchObject({
        id: SHARED_GONE,
        snippet: "",
        messageId: `peer_${SHARED_GONE}`,
      });
      expect((await db.getMessage(chatSharedRefId, `peer_sw${String(699).padStart(20, "0")}`))?.replyTo).toMatchObject({
        id: SHARED_GONE,
        snippet: "",
        messageId: `peer_${SHARED_GONE}`,
      });

      // Probe (a): rows 0 (evicted) and 699 (in map) both unresolved quoting `BOTH_REF` -> both cleared!
      const bothRow0 = `peer_bw${String(0).padStart(20, "0")}`;
      const bothRow699 = `peer_bw${String(699).padStart(20, "0")}`;
      expect(await internals2.forgetQuotes(chatBothUnresolvedId, new Map([[`peer_${BOTH_REF}`, BOTH_REF]]))).toEqual([
        bothRow0,
        bothRow699,
      ]);
      expect((await db.getMessage(chatBothUnresolvedId, bothRow0))?.replyTo).toMatchObject({
        id: BOTH_REF,
        snippet: "",
        messageId: `peer_${BOTH_REF}`,
      });
      expect((await db.getMessage(chatBothUnresolvedId, bothRow699))?.replyTo).toMatchObject({
        id: BOTH_REF,
        snippet: "",
        messageId: `peer_${BOTH_REF}`,
      });

      // Probe (b): row 0 unresolved (evicted) + row 699 resolved (`messageId` indexed) quoting `LATE_REF` -> both cleared!
      const lateRow0 = `peer_mw${String(0).padStart(20, "0")}`;
      const lateRow699 = `peer_mw${String(699).padStart(20, "0")}`;
      expect(await internals2.forgetQuotes(chatLateResolvedId, new Map([[`peer_${LATE_REF}`, LATE_REF]]))).toEqual([
        lateRow0,
        lateRow699,
      ]);
      expect((await db.getMessage(chatLateResolvedId, lateRow0))?.replyTo).toMatchObject({
        id: LATE_REF,
        snippet: "",
        messageId: `peer_${LATE_REF}`,
      });
      expect((await db.getMessage(chatLateResolvedId, lateRow699))?.replyTo).toMatchObject({
        id: LATE_REF,
        snippet: "",
        messageId: `peer_${LATE_REF}`,
      });

      expect(messageGetAllCalls).toHaveLength(0);
      expect(getMessagesSpy).not.toHaveBeenCalled();
    } finally {
      await node2.shutdown();
    }
  }, 60_000);

  it("prunes deleted unresolved community replies in forgetGroupMessage, cancels armed quoteSweeps on groupHistoryGone, and pages settleHistory", async () => {
    const commState = CommunitySession.create("Quote Prune Community", 1_000);
    const groupId = commState.id;
    const chat = `group:${groupId}`;
    await db.putGroup({ id: groupId, createdAt: 1_000, community: commState });
    await db.putSettings({ online: false, nick: "", relays: [], iceServers: [], mints: [], mintsInitialized: true });

    const node = new GhostlyNode(
      { onState: vi.fn(), onMessages: vi.fn(), onMessageChanges: vi.fn(), onCallSignal: vi.fn() },
      { transport: fixtureTransport as never, automaticWallets: false, nativeTransports: {}, singleDevice: true, apps: false },
    );
    try {
      await node.start();
      const internals = node as unknown as {
        storeNewMessage(m: StoredMessage): Promise<boolean>;
        forgetGroupMessage(c: string, id: string): Promise<void>;
        chatOps: {
          unresolvedQuoteOrder: Map<string, Map<string, string>>;
          quotesOverflowed: Set<string>;
        };
        quoteSweeps: { chats: Map<string, unknown> };
        groups: { flush(): Promise<void> };
      };
      const author = commState.chain[0]!.by;
      for (let i = 0; i < UNRESOLVED_QUOTES_MAX; i++) {
        await internals.storeNewMessage({
          id: `${author}:0:0000000000000000:r${String(i).padStart(4, "0")}`,
          linkId: chat,
          sender: "peer",
          member: author,
          text: `unresolved reply ${i}`,
          timestamp: 2_000 + i,
          via: "datalink",
          replyTo: { id: `${author}:0:0000000000000000:orig${i}`, author, snippet: `quote ${i}` },
        });
      }
      expect(internals.chatOps.unresolvedQuoteOrder.get(chat)?.size).toBe(UNRESOLVED_QUOTES_MAX);
      expect(internals.chatOps.quotesOverflowed.has(chat)).toBe(false);

      // Delete two unresolved replies for everyone -> frees 2 slots without triggering overflow when 2 new ones arrive!
      await internals.forgetGroupMessage(chat, `${author}:0:0000000000000000:r0000`);
      await internals.forgetGroupMessage(chat, `${author}:0:0000000000000000:r0001`);
      expect(internals.chatOps.unresolvedQuoteOrder.get(chat)?.size).toBe(UNRESOLVED_QUOTES_MAX - 2);

      for (let i = UNRESOLVED_QUOTES_MAX; i < UNRESOLVED_QUOTES_MAX + 2; i++) {
        await internals.storeNewMessage({
          id: `${author}:0:0000000000000000:r${String(i).padStart(4, "0")}`,
          linkId: chat,
          sender: "peer",
          member: author,
          text: `unresolved reply ${i}`,
          timestamp: 2_000 + i,
          via: "datalink",
          replyTo: { id: `${author}:0:0000000000000000:orig${i}`, author, snippet: `quote ${i}` },
        });
      }
      expect(internals.chatOps.unresolvedQuoteOrder.get(chat)?.size).toBe(UNRESOLVED_QUOTES_MAX);
      expect(internals.chatOps.quotesOverflowed.has(chat)).toBe(false);
      await internals.groups.flush();
      const savedGroup = (await db.getGroups()).find(g => g.id === groupId)!;
      expect(savedGroup.unresolvedQuotes?.[`${author}:0:0000000000000000:orig0`]).toBeUndefined();
      expect(savedGroup.unresolvedQuotesOverflowed).toBeUndefined();

      // Leaving the community cancels the armed 250 ms quoteSweeps entry immediately.
      await internals.forgetGroupMessage(chat, `${author}:0:0000000000000000:orig10`);
      await internals.forgetGroupMessage(chat, `${author}:0:0000000000000000:orig11`);
      expect(internals.quoteSweeps.chats.has(chat)).toBe(true);
      await node.leaveGroup({ groupId });
      expect(internals.quoteSweeps.chats.has(chat)).toBe(false);
    } finally {
      await node.shutdown();
    }

    // Booting with a pre-upgrade future-clock row (`timestamp > Date.now()`, `sentAt === undefined`) settles via `getMessagePage`, never `getMessages`.
    const aheadGroup = CommunitySession.create("Ahead Settle Community", 1_000);
    const aheadChat = `group:${aheadGroup.id}`;
    await db.putGroup({ id: aheadGroup.id, createdAt: 1_000, community: aheadGroup });
    await db.putMessage({
      id: `${aheadGroup.chain[0]!.by}:0:0000000000000000:1`,
      linkId: aheadChat,
      sender: "peer",
      member: aheadGroup.chain[0]!.by,
      text: "older row",
      timestamp: Date.now() - 5_000,
      sentAt: Date.now() - 5_000,
      via: "datalink",
    });
    const futureTs = Date.now() + 60_000;
    await db.putMessage({
      id: `${aheadGroup.chain[0]!.by}:0:0000000000000000:2`,
      linkId: aheadChat,
      sender: "peer",
      member: aheadGroup.chain[0]!.by,
      text: "future clock row",
      timestamp: futureTs,
      via: "datalink",
    });
    const getMessagesSpy = vi.spyOn(db, "getMessages");
    const nodeAhead = new GhostlyNode(
      { onState: vi.fn(), onMessages: vi.fn(), onMessageChanges: vi.fn(), onCallSignal: vi.fn() },
      { transport: fixtureTransport as never, automaticWallets: false, nativeTransports: {}, singleDevice: true, apps: false },
    );
    try {
      await nodeAhead.start();
      const settled = await db.getMessage(aheadChat, `${aheadGroup.chain[0]!.by}:0:0000000000000000:2`);
      expect(settled?.sentAt).toBe(futureTs);
      expect(settled!.timestamp).toBeLessThanOrEqual(Date.now());
      expect(getMessagesSpy).not.toHaveBeenCalled();
    } finally {
      await nodeAhead.shutdown();
    }
  });
});
