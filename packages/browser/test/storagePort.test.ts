import { IDBFactory, IDBIndex, IDBKeyRange, IDBObjectStore } from "fake-indexeddb";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StoragePort } from "../src/engine/storagePort";
import { createProfileKey } from "../src/shared/profileKey";
import { refusedRow } from "../src/shared/refusals";
import type { StoredGroup, StoredLink, StoredMessage, StoredPayment } from "../src/shared/types";
// covers: storage.indexeddb

await import("../src/engine/db");
let idb: typeof import("../src/shared/idb");
let db: typeof import("../src/engine/db").db;
let idbStoragePort: StoragePort;
let dataKey: typeof import("../src/engine/dataKey");
let sealedRows: typeof import("../src/engine/sealedRows");

const realDeriveKey = crypto.subtle.deriveKey.bind(crypto.subtle);

beforeEach(async () => {
  vi.stubGlobal("indexedDB", new IDBFactory());
  vi.stubGlobal("IDBKeyRange", IDBKeyRange);
  vi.resetModules();
  dataKey = await import("../src/engine/dataKey");
  sealedRows = await import("../src/engine/sealedRows");
  idb = await import("../src/shared/idb");
  ({ db, idbStoragePort } = await import("../src/engine/db"));
}, 60_000);

afterEach(() => {
  dataKey?.dropDataKey();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

let seq = 0;
const msg = (linkId: string, patch: Partial<StoredMessage> = {}): StoredMessage => {
  const n = ++seq;
  return {
    linkId,
    id: `m${String(n).padStart(4, "0")}`,
    text: `message ${n}`,
    sender: "peer",
    timestamp: 1_700_000_000_000 + n,
    via: "datalink",
    ...patch,
  };
};

describe("DB_VERSION 18 schema and v17 -> v18 migration", () => {
  it("exposes DB_VERSION 18 or later and upgrades an existing v17 database, backfilling payment, wire and reply indexes", async () => {
    expect(idb.DB_VERSION).toBeGreaterThanOrEqual(18);
    expect(idb.PAYMENT_INDEX).toBe("byLinkPayment");
    expect(idb.WIRE_INDEX).toBe("byLinkWire");
    expect(idb.REPLY_INDEX).toBe("byLinkReplyTo");

    const fileRow = msg("chat-v17", {
      id: "me_file1",
      sender: "me",
      text: "",
      file: { id: "chat-v17-out-f1", name: "spec.pdf", size: 42, mime: "application/pdf" },
    });
    const payRow = msg("chat-v17", { id: "me_pay1", sender: "me", text: "21 sats", paymentId: "pay-17" });
    const wireRow = msg("chat-v17", { id: "peer_w17", sender: "peer", text: "wired hello", wireId: "wire-17" });
    const replyRow = msg("chat-v17", {
      id: "peer_r17",
      sender: "peer",
      text: "quoting wired",
      wireId: "wire-reply-17",
      replyTo: { id: "wire-17", snippet: "wired hello", from: "peer", messageId: wireRow.id },
    });
    const plainRows = Array.from({ length: 120 }, (_, i) => msg("chat-v17", { id: `plain_${i}`, text: `plain ${i}` }));

    // Build a v17 schema (before the v18 secondary indexes existed) populated with historical rows.
    await new Promise<void>((resolve, reject) => {
      const open = indexedDB.open("ghostly", 17);
      open.onupgradeneeded = () => {
        const old = open.result;
        old.createObjectStore(idb.STORES.links, { keyPath: "id" });
        const messages = old.createObjectStore(idb.STORES.messages, { keyPath: ["linkId", "id"] });
        messages.createIndex("byLink", "linkId");
        messages.createIndex("byLinkTime", ["linkId", "timestamp"]);
        messages.createIndex(idb.CARD_INDEX, "card.kind");
        messages.createIndex(idb.FILE_INDEX, ["linkId", "file.id"]);
        messages.createIndex(idb.FRAME_INDEX, ["linkId", "frame.t"]);
        for (const row of [fileRow, payRow, wireRow, replyRow, ...plainRows]) messages.put(row);
      };
      open.onsuccess = () => { open.result.close(); resolve(); };
      open.onerror = () => reject(open.error);
    });

    const opened = await idb.openDb();
    expect(opened.version).toBe(idb.DB_VERSION);
    const tx = opened.transaction(idb.STORES.messages, "readonly");
    const store = tx.objectStore(idb.STORES.messages);
    expect([...store.indexNames]).toEqual(
      expect.arrayContaining([idb.FILE_INDEX, idb.FRAME_INDEX, idb.PAYMENT_INDEX, idb.WIRE_INDEX, idb.REPLY_INDEX]),
    );

    // Sparse indexes hold only the rows carrying each indexed field, never plain text rows.
    expect(await idb.wrap(store.count())).toBe(124);
    expect(await idb.wrap(store.index(idb.FILE_INDEX).count())).toBe(1);
    expect(await idb.wrap(store.index(idb.PAYMENT_INDEX).count())).toBe(1);
    expect(await idb.wrap(store.index(idb.WIRE_INDEX).count())).toBe(2);
    expect(await idb.wrap(store.index(idb.REPLY_INDEX).count())).toBe(1);

    expect((await idbStoragePort.findByFileId("chat-v17", "chat-v17-out-f1"))?.id).toBe(fileRow.id);
    expect((await idbStoragePort.findByPaymentId("chat-v17", "pay-17"))?.id).toBe(payRow.id);
    expect((await idbStoragePort.findByWireId("chat-v17", "wire-17")).map((m) => m.id)).toEqual([wireRow.id]);
    expect((await idbStoragePort.findByReplyTo("chat-v17", wireRow.id)).map((m) => m.id)).toEqual([replyRow.id]);
  });
});

describe("StoragePort indexed point lookups", () => {
  it("uses secondary indexes without calling objectStore.getAll on unsealed profiles", async () => {
    for (let i = 0; i < 150; i++) await idbStoragePort.addMessage(msg("chat-a", { text: `filler ${i}` }));
    const f = msg("chat-a", { file: { id: "chat-a-in-1", name: "photo.jpg", size: 10, mime: "image/jpeg" } });
    const pMe = msg("chat-a", { id: "me_p1", sender: "me", timestamp: 2_000, paymentId: "pay-shared" });
    const pPeer = msg("chat-a", { id: "peer_p1", sender: "peer", timestamp: 1_000, paymentId: "pay-shared" });
    const wPeer = msg("chat-a", { id: "peer_w1", sender: "peer", timestamp: 3_000, wireId: "wire-dup" });
    const wMe = msg("chat-a", { id: "me_w1", sender: "me", timestamp: 2_500, wireId: "wire-dup" });
    const r2 = msg("chat-a", {
      id: "r_b",
      timestamp: 4_000,
      replyTo: { id: "wire-dup", snippet: "hi", from: "me", messageId: wMe.id },
    });
    const r1 = msg("chat-a", {
      id: "r_a",
      timestamp: 4_000,
      replyTo: { id: "wire-dup", snippet: "hi", from: "me", messageId: wMe.id },
    });
    // Unresolved reply (no messageId yet) and rows in neighbor chats must never pollute results.
    const unresolved = msg("chat-a", { id: "r_unresolved", replyTo: { id: "wire-dup", snippet: "hi" } });
    const otherChat = msg("chat-a-2", {
      file: { id: "chat-a-in-1", name: "other.jpg", size: 10, mime: "image/jpeg" },
      paymentId: "pay-shared",
      wireId: "wire-dup",
      replyTo: { id: "wire-dup", snippet: "other", messageId: wMe.id },
    });
    for (const row of [f, pMe, pPeer, wPeer, wMe, r2, r1, unresolved, otherChat]) await idbStoragePort.addMessage(row);

    const storeGetAll = vi.spyOn(IDBObjectStore.prototype, "getAll");
    const indexGetAll = vi.spyOn(IDBIndex.prototype, "getAll");

    expect((await idbStoragePort.findByFileId("chat-a", "chat-a-in-1"))?.id).toBe(f.id);
    expect(await idbStoragePort.findByFileId("chat-a", "missing")).toBeUndefined();

    expect((await idbStoragePort.findByPaymentId("chat-a", "pay-shared"))?.id).toBe(pPeer.id);
    expect((await idbStoragePort.findByPaymentId("chat-a", "pay-shared", { sender: "me" }))?.id).toBe(pMe.id);
    expect(await idbStoragePort.findByPaymentId("chat-a", "missing")).toBeUndefined();

    expect((await idbStoragePort.findByWireId("chat-a", "wire-dup")).map((m) => m.id)).toEqual([wMe.id, wPeer.id]);
    expect(await idbStoragePort.findByWireId("chat-a", "missing")).toEqual([]);

    // Same timestamp ties break by id, matching getMessages.
    expect((await idbStoragePort.findByReplyTo("chat-a", wMe.id)).map((m) => m.id)).toEqual(["r_a", "r_b"]);
    expect(await idbStoragePort.findByReplyTo("chat-a", "nobody")).toEqual([]);

    expect(storeGetAll).not.toHaveBeenCalled();
    expect(indexGetAll).toHaveBeenCalled();
  });

  it("keeps payment, wire and reply indexes in step across patches, deletes and chat/group removal", async () => {
    const target = msg("group:team", { id: "mem:0:1", member: "mem", wireId: "w-1" });
    const reply = msg("group:team", {
      id: "mem:0:2",
      member: "mem",
      replyTo: { id: "mem:0:1", snippet: "before" },
    });
    const pay = msg("chat-x", { id: "me_pay", sender: "me", paymentId: "p-99", wireId: "w-99" });
    for (const row of [target, reply, pay]) await idbStoragePort.addMessage(row);

    // Resolving replyTo.messageId via patchMessages adds the row to REPLY_INDEX.
    expect(await idbStoragePort.findByReplyTo("group:team", target.id)).toEqual([]);
    await idbStoragePort.patchMessages("group:team", [reply.id], (m) => ({
      replyTo: { ...m.replyTo!, messageId: target.id, snippet: "" },
    }));
    expect((await idbStoragePort.findByReplyTo("group:team", target.id)).map((m) => m.id)).toEqual([reply.id]);

    await idbStoragePort.deleteMessage("chat-x", pay.id);
    expect(await idbStoragePort.findByPaymentId("chat-x", "p-99")).toBeUndefined();
    expect(await idbStoragePort.findByWireId("chat-x", "w-99")).toEqual([]);

    await idbStoragePort.deleteGroup("team");
    expect(await idbStoragePort.findByReplyTo("group:team", target.id)).toEqual([]);
  });
});

describe("StoragePort pagination, summary and search", () => {
  it("supports both before and after windows through getMessagePage", async () => {
    for (const [id, timestamp] of [["a", 10], ["b", 20], ["c", 20], ["d", 30], ["e", 40]] as const) {
      await idbStoragePort.putMessage(msg("chat-page", { id, timestamp }));
    }
    const tail = await idbStoragePort.getMessagePage("chat-page", { limit: 2 });
    expect(tail.messages.map((m) => m.id)).toEqual(["d", "e"]);
    expect(tail.more).toBe(true);

    const forward = await idbStoragePort.getMessagePage("chat-page", {
      after: { timestamp: 20, id: "b" },
      before: { timestamp: 40, id: "e" },
      limit: 5,
    });
    expect(forward.messages.map((m) => m.id)).toEqual(["c", "d"]);
    expect(forward.more).toBe(false);
  });

  it("computes boot and unmark summary metadata without loading full history", async () => {
    await idbStoragePort.addMessage(msg("group:g", { id: "m1", timestamp: 100, sender: "peer", mentioned: true }));
    // Edit-added mention does not count as a fresh mention mark.
    await idbStoragePort.addMessage(
      msg("group:g", { id: "m2", timestamp: 200, sender: "peer", mentioned: true, mentionedByEdit: true }),
    );
    await idbStoragePort.addMessage(msg("group:g", { id: "m3", timestamp: 300, sender: "peer" }));
    await idbStoragePort.addMessage(msg("group:g", { id: "m4", timestamp: 400, sender: "me" }));
    await idbStoragePort.addMessage(msg("group:g", { id: "m5", timestamp: 500, sender: "peer", event: "joined" }));

    const storeGetAll = vi.spyOn(IDBObjectStore.prototype, "getAll");
    const summary = await idbStoragePort.getMessageSummary("group:g");
    expect(storeGetAll).not.toHaveBeenCalled();
    expect(summary.newestRow?.id).toBe("m5");
    expect(summary.lastMessage?.id).toBe("m4");
    expect(summary.lastPeerMessage?.id).toBe("m3");
    expect(summary.lastMentionMessage?.id).toBe("m1");
    expect(summary.truncated).toBe(false);

    // Skipping m3 (for example after deleting m3) moves lastPeerMessage back to m2.
    const skipped = await idbStoragePort.getMessageSummary("group:g", { skipId: "m3" });
    expect(skipped.lastPeerMessage?.id).toBe("m2");

    // A tiny scanLimit stops early and marks truncated = true when older rows remain.
    const capped = await idbStoragePort.getMessageSummary("group:g", { scanLimit: 2 });
    expect(capped.newestRow?.id).toBe("m5");
    expect(capped.lastMessage?.id).toBe("m4");
    expect(capped.lastPeerMessage).toBeUndefined();
    expect(capped.truncated).toBe(true);
  });

  it("paginates searchMessages newest-first with folding, system-line filtering and maxScan bounds", async () => {
    const rows: StoredMessage[] = [
      msg("chat-1", { id: "join_1", timestamp: 10, text: "👋 Alice joined", joinLine: true }),
      msg("chat-1", {
        id: "peer_1_refused",
        timestamp: 20,
        ...refusedRow({ amount: 21, network: "mainnet", reason: "Cafe closed" }),
      }),
      msg("chat-1", { id: "pay_1", timestamp: 30, text: "Café payment", paymentId: "p-cafe" }),
      msg("chat-1", { id: "hit_a", timestamp: 40, text: "First **Café** note" }),
      msg("chat-1", { id: "hit_b", timestamp: 40, text: "Second [cAfE](https://example.test)" }),
      msg("chat-1", { id: "miss_1", timestamp: 50, text: "unrelated line" }),
      msg("chat-1", {
        id: "hit_file",
        timestamp: 60,
        text: "",
        file: { id: "f-cafe", name: "ＣＡＦＥ-menu.pdf", size: 5, mime: "application/pdf" },
      }),
      msg("chat-2", { id: "grp_evt", timestamp: 70, text: "cafe", event: "renamed" }),
      msg("chat-2", { id: "hit_c2", timestamp: 80, text: "Another cafe in chat 2" }),
    ];
    for (const r of rows) await idbStoragePort.addMessage(r);

    const storeGetAll = vi.spyOn(IDBObjectStore.prototype, "getAll");

    // Walk across explicit linkIds with limit = 1 and maxScan = 2 until nextCursor is exhausted.
    const collected: string[] = [];
    let cursor: import("../src/engine/storagePort").MessageSearchCursor | undefined;
    for (let guard = 0; guard < 20; guard++) {
      const page = await idbStoragePort.searchMessages("  *cafe*  ", {
        linkIds: ["chat-2", "chat-1", "chat-2"],
        limit: 1,
        maxScan: 2,
        cursor,
      });
      collected.push(...page.messages.map((m) => m.id));
      cursor = page.nextCursor;
      if (!cursor) break;
    }
    expect(collected).toEqual(["hit_c2", "hit_file", "hit_b", "hit_a"]);
    expect(storeGetAll).not.toHaveBeenCalled();

    // Profile-wide discovery (neither linkId nor linkIds) walks scopes in key order.
    const allScopes: string[] = [];
    cursor = undefined;
    for (let guard = 0; guard < 20; guard++) {
      const page = await idbStoragePort.searchMessages("cafe", { limit: 2, cursor });
      allScopes.push(...page.messages.map((m) => `${m.linkId}/${m.id}`));
      cursor = page.nextCursor;
      if (!cursor) break;
    }
    expect(allScopes).toEqual(["chat-1/hit_file", "chat-1/hit_b", "chat-1/hit_a", "chat-2/hit_c2"]);

    expect(await idbStoragePort.searchMessages("   ", { limit: 10 })).toEqual({ messages: [] });
  });
});

describe("encrypted / sealed profile invariants", () => {
  const indexKeys = (index: IDBIndex): Promise<IDBValidKey[]> =>
    new Promise((resolve, reject) => {
      const keys: IDBValidKey[] = [];
      const req = index.openKeyCursor();
      req.onerror = () => reject(req.error);
      req.onsuccess = () => {
        const cur = req.result;
        if (!cur) { resolve(keys); return; }
        keys.push(cur.key);
        cur.continue();
      };
    });

  beforeEach(async () => {
    vi.spyOn(crypto.subtle, "deriveKey").mockImplementation(((
      algorithm: Pbkdf2Params,
      ...rest: [CryptoKey, AesKeyGenParams, boolean, KeyUsage[]]
    ) => realDeriveKey({ ...algorithm, iterations: 1_000 }, ...rest)) as typeof crypto.subtle.deriveKey);
    dataKey.setDataKey((await createProfileKey("correct horse battery staple", "")).key);
    dataKey.setSealedOnly(true);
  });

  it("leaks zero Phase 1 secrets into raw IDB records or v18 indexes while keeping indexed lookups working", async () => {
    const secretSeed = "top-secret-link-seed-#1!";
    const secretInvite = "ghostly1-secret-invite-#2!";
    const secretPeerKey = "secret-paired-peer-key-#3!";
    const secretGroupEpoch = "secret-group-epoch-key-#4!";
    const secretCashuToken = "cashuB-secret-bearer-token-#5!";

    const link: StoredLink = {
      id: "chat-sec",
      seedB64: secretSeed,
      encKeyB64: "secret-enc-#6!",
      participationSeed: "secret-part-#7!",
      pairedPeerKey: secretPeerKey,
      inviteCode: secretInvite,
      peerPubKeyZ32: "pub-z32",
      createdAt: 1,
    };
    const group = {
      id: "grp-sec",
      createdAt: 1,
      invitation: { name: "Vault", admin: "adm", linkId: "chat-sec", e: 0, n: 1, seedB64: secretGroupEpoch, pieces: [] },
    } as StoredGroup;
    const payment: StoredPayment = {
      id: "pay-sec-1",
      linkId: "chat-sec",
      kind: "payment",
      direction: "out",
      amount: 50,
      unit: "sat",
      state: "pending",
      createdAt: 10,
      token: secretCashuToken,
    };

    await idbStoragePort.putLink(link);
    await idbStoragePort.putGroup(group);
    const sealedPayment = await sealedRows.sealRow(idb.STORES.payments, payment);
    await idb.committed((await idb.store(idb.STORES.payments, "readwrite")).put(sealedPayment));

    const orig = msg("chat-sec", { id: "me_wsec", sender: "me", wireId: "wire-sec-1", paymentId: payment.id });
    const reply = msg("chat-sec", {
      id: "peer_rsec",
      sender: "peer",
      wireId: "wire-sec-2",
      replyTo: { id: "wire-sec-1", snippet: "ok", from: "me", messageId: orig.id },
    });
    await idbStoragePort.addMessage(orig);
    await idbStoragePort.addMessage(reply);

    // Inspect raw disk/IDB contents and every index key on STORES.messages.
    const opened = await idb.openDb();
    const rawDump = JSON.stringify({
      links: await idb.wrap(opened.transaction(idb.STORES.links).objectStore(idb.STORES.links).getAll()),
      groups: await idb.wrap(opened.transaction(idb.STORES.groups).objectStore(idb.STORES.groups).getAll()),
      payments: await idb.wrap(opened.transaction(idb.STORES.payments).objectStore(idb.STORES.payments).getAll()),
      paymentKeys: await indexKeys(
        opened.transaction(idb.STORES.messages).objectStore(idb.STORES.messages).index(idb.PAYMENT_INDEX),
      ),
      wireKeys: await indexKeys(
        opened.transaction(idb.STORES.messages).objectStore(idb.STORES.messages).index(idb.WIRE_INDEX),
      ),
      replyKeys: await indexKeys(
        opened.transaction(idb.STORES.messages).objectStore(idb.STORES.messages).index(idb.REPLY_INDEX),
      ),
    });
    for (const secret of [secretSeed, secretInvite, secretPeerKey, secretGroupEpoch, secretCashuToken, "#6!", "#7!"]) {
      expect(rawDump).not.toContain(secret);
    }

    // Unlocked reads open links/groups cleanly and run indexed message queries without full-history scans.
    expect((await idbStoragePort.getLinks())[0]?.seedB64).toBe(secretSeed);
    expect((await idbStoragePort.getGroups())[0]?.invitation?.seedB64).toBe(secretGroupEpoch);
    expect((await idbStoragePort.findByPaymentId("chat-sec", "pay-sec-1", { sender: "me" }))?.id).toBe(orig.id);
    expect((await idbStoragePort.findByWireId("chat-sec", "wire-sec-1")).map((m) => m.id)).toEqual([orig.id]);
    expect((await idbStoragePort.findByReplyTo("chat-sec", orig.id)).map((m) => m.id)).toEqual([reply.id]);

    // Defensive check for future Phase 2 sealed message fields while locked: non-key SealedField objects are omitted
    // from IDB secondary indexes and ignored by searchMessages without throwing or leaking ciphertext.
    dataKey.dropDataKey();
    const sealedEnvelope = { v: 2 as const, iv: "aXYxMjM0NTY3ODkw", ct: "Y2lwaGVydGV4dA" };
    await idbStoragePort.putMessage({
      ...msg("chat-sec", { id: "phase2_row", timestamp: 9_999 }),
      text: sealedEnvelope as unknown as string,
      paymentId: sealedEnvelope as unknown as string,
      wireId: sealedEnvelope as unknown as string,
    });
    expect(await idbStoragePort.searchMessages("Y2lwaGVydGV4dA", { linkId: "chat-sec", limit: 10 })).toEqual({
      messages: [],
    });
    expect(db).toBe(idbStoragePort);
  });
});
