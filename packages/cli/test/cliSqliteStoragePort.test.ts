import type { Server } from "node:http";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { deserialize } from "node:v8";
import { createIdentity } from "@ghostly/core";
import { dropDataKey, setDataKey } from "@ghostly/browser/engine/dataKey";
import { sealRow } from "@ghostly/browser/engine/sealedRows";
import { openDb, STORES } from "@ghostly/browser/shared/idb";
import { createProfileKey } from "@ghostly/browser/shared/profileKey";
import type { StoredLink, StoredMessage } from "@ghostly/browser/shared/types";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createProfile, profilePaths } from "../src/profiles";
import { startRuntime, type Runtime } from "../src/runtime/engine";
import * as legacyMod from "../src/runtime/messageStoreLegacy";
import { MESSAGES_SQLITE, openCliMessageStore, PROFILE_KEY_FILE } from "../src/runtime/profileMessageStore";
import * as rowsMod from "../src/runtime/rows";
import { openPersistentIndexedDb } from "../src/runtime/storage";
import { error, ghostly, home, hyperdhtTestnet, localRelay, ok, Running } from "./support/cli";
// covers: headless.storage, headless.daemon

const PROFILE_PASS = "correct horse battery staple profile";
const BACKUP_PASS = "correct horse battery staple backup";

function snapshotMessagesRecords(dbDir: string): { records: unknown[]; onDisk?: boolean; rows?: unknown } | undefined {
  const snapPath = join(dbDir, "snapshot.bin");
  if (!existsSync(snapPath)) return undefined;
  const snap = deserialize(readFileSync(snapPath)) as {
    databases: { name: string; stores: { name: string; records: unknown[]; onDisk?: boolean; rows?: unknown }[] }[];
  };
  return snap.databases.find((d) => d.name === "ghostly")?.stores.find((s) => s.name === "messages");
}

function journalHasMessagesOp(dbDir: string): boolean {
  const journalPath = join(dbDir, "journal.bin");
  if (!existsSync(journalPath)) return false;
  const buf = readFileSync(journalPath);
  for (let offset = 0; offset + 4 <= buf.length;) {
    const len = buf.readUInt32BE(offset);
    if (offset + 4 + len > buf.length) break;
    const ops = deserialize(buf.subarray(offset + 4, offset + 4 + len)) as { db?: string; store?: string }[];
    offset += 4 + len;
    if (ops.some((op) => op.db === "ghostly" && op.store === "messages")) return true;
  }
  return false;
}

function makePairedLink(id: string, label: string): StoredLink {
  const own = createIdentity();
  const peer = createIdentity();
  const part = createIdentity();
  return {
    id,
    label,
    profile: "paired-chat/1",
    createdAt: 1_700_000_000_000,
    seedB64: own.seedB64,
    encKeyB64: createIdentity().seedB64,
    participationSeed: part.seedB64,
    peerPubKeyZ32: peer.pubKeyZ32,
    pairedPeerKey: peer.pubKeyZ32,
    peerTrust: { version: 1, verifiedKey: peer.pubKeyZ32 },
  };
}

describe("CLI daemon runtime wired to SqliteStoragePort + FTS5", { timeout: 240_000 }, () => {
  let relays: { url: string; server: Server }[] = [];
  let dht: { bootstrap: string; destroy(): Promise<void> };
  let netEnv: NodeJS.ProcessEnv;
  const daemons: Running[] = [];
  const runtimes: Runtime[] = [];

  beforeAll(async () => {
    relays = await Promise.all([localRelay(), localRelay()]);
    dht = await hyperdhtTestnet();
    netEnv = {
      GHOSTLY_HYPERDHT_BOOTSTRAP: dht.bootstrap,
      GHOSTLY_PKARR_RELAYS: relays.map((r) => r.url).join(","),
    };
  }, 60_000);

  afterEach(async () => {
    while (runtimes.length) {
      await runtimes.pop()!.close().catch(() => {});
    }
    dropDataKey();
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    await Promise.all(daemons.splice(0).map((d) => d.stop()));
    await dht?.destroy();
    for (const r of relays) r.server.close();
  }, 30_000);

  async function startDaemon(dir: string, extraEnv?: NodeJS.ProcessEnv): Promise<Running> {
    const proc = new Running(["--home", dir, "daemon"], { ...netEnv, ...extraEnv });
    daemons.push(proc);
    await proc.waitFor((line) => line.daemon === "ready");
    return proc;
  }

  it("fresh CLI profile creates messages.sqlite, sends/receives/searches via FTS5, restarts, backs up/restores, and never mirrors messages in snapshot.bin or journal.bin", async () => {
    const alice = home("sqlite-fresh-alice");
    const bob = home("sqlite-fresh-bob");
    const as = (dir: string, ...args: string[]) => ghostly(["--home", dir, ...args], { env: netEnv });

    let aliceDaemon = await startDaemon(alice);
    let bobDaemon = await startDaemon(bob);

    const invite = ok(await as(alice, "invite", "create", "--label", "bob")).invite as string;
    ok(await as(bob, "invite", "join", invite, "--label", "alice"));
    ok(await as(alice, "chat", "wait", "bob", "--until", "live", "--timeout", "90"));

    const m1 = ok(await as(alice, "send", "bob", "Deployment telemetryalpha42 green", "--wait", "delivered")).messageId as string;
    const bobHistory1 = ok(await as(bob, "chat", "history", "alice")).messages as { id: string; text?: string }[];
    const bobM1 = bobHistory1.find((m) => m.text?.includes("telemetryalpha42"))!.id;
    ok(await as(bob, "send", "alice", "Ação rápida confirmada", "--reply", bobM1, "--wait", "delivered"));
    const m3 = ok(await as(alice, "send", "bob", "temporary draft line", "--wait", "delivered")).messageId as string;
    ok(await as(alice, "edit", "bob", m3, "finalized architecture roadmap", "--wait", "confirmed"));

    const aliceDbDir = join(alice, "profiles", "default", "db");
    const bobDbDir = join(bob, "profiles", "default", "db");
    expect(existsSync(join(aliceDbDir, MESSAGES_SQLITE))).toBe(true);
    expect(existsSync(join(bobDbDir, MESSAGES_SQLITE))).toBe(true);
    if (process.platform !== "win32") {
      expect(statSync(join(aliceDbDir, MESSAGES_SQLITE)).mode & 0o777).toBe(0o600);
    }

    // Zero STORES.messages growth in journal.bin and snapshot.bin.
    expect(journalHasMessagesOp(aliceDbDir)).toBe(false);
    expect(journalHasMessagesOp(bobDbDir)).toBe(false);
    const snapMsgBefore = snapshotMessagesRecords(aliceDbDir);
    if (snapMsgBefore) {
      expect(snapMsgBefore.records).toEqual([]);
      expect(snapMsgBefore.onDisk).toBeUndefined();
    }

    // Trigram FTS5 mid-word substring, accent-folded, and post-edit search through the live daemon.
    const searchTelemetry = ok(await as(alice, "engine", "searchMessages", JSON.stringify({ query: "metryalpha4" }))) as {
      messages: StoredMessage[];
    };
    expect(searchTelemetry.messages.map((m) => m.id)).toEqual([m1]);

    const searchAccent = ok(await as(alice, "engine", "searchMessages", JSON.stringify({ query: "acao rapida" }))) as {
      messages: StoredMessage[];
    };
    expect(searchAccent.messages).toHaveLength(1);
    expect(searchAccent.messages[0]!.replyTo?.messageId).toBe(m1);

    const searchOldDraft = ok(await as(alice, "engine", "searchMessages", JSON.stringify({ query: "temporary draft" }))) as {
      messages: StoredMessage[];
    };
    expect(searchOldDraft.messages).toEqual([]);

    const searchEdited = ok(await as(alice, "engine", "searchMessages", JSON.stringify({ query: "tecture roadm" }))) as {
      messages: StoredMessage[];
    };
    expect(searchEdited.messages.map((m) => m.id)).toEqual([m3]);

    const aliceChatId = (ok(await as(alice, "chat", "list")).chats as { id: string }[])[0]!.id;
    const foundChats = ok(
      await as(alice, "engine", "chatsFound", JSON.stringify({ query: "metryalpha4", linkIds: [aliceChatId] })),
    );
    expect(foundChats).toEqual([aliceChatId]);

    // Saved messages work seamlessly via StoragePort without touching IDB STORES.messages.
    ok(await as(alice, "saved", "add", "bob", m1));
    const savedList = ok(await as(alice, "saved", "list")).saved as { message: { id: string } }[];
    expect(savedList.map((s) => s.message.id)).toEqual([m1]);

    // Backup while running exports 100% of SQLite messages into Format 1 snapshot, and restore migrates them cleanly.
    const backupFile = join(alice, "alice.ghostly-backup");
    ok(await ghostly(["--home", alice, "profile", "backup", "--out", backupFile], {
      env: { ...netEnv, GHOSTLY_BACKUP_PASSPHRASE: BACKUP_PASS },
    }));

    // Restart both daemons and verify full message retention + zero STORES.messages snapshot/journal growth.
    await aliceDaemon.stop();
    await bobDaemon.stop();

    const snapMsgClosed = snapshotMessagesRecords(aliceDbDir);
    expect(snapMsgClosed?.records ?? []).toEqual([]);
    expect(snapMsgClosed?.onDisk).toBeUndefined();
    expect(journalHasMessagesOp(aliceDbDir)).toBe(false);

    aliceDaemon = await startDaemon(alice);
    bobDaemon = await startDaemon(bob);

    const historyAfterRestart = (ok(await as(alice, "chat", "history", "bob")).messages as { id: string; text: string; event?: string }[]);
    expect(historyAfterRestart.filter((m) => !m.event && m.text !== "👋 joined").map((m) => m.text)).toEqual([
      "Deployment telemetryalpha42 green",
      "Ação rápida confirmada",
      "finalized architecture roadmap",
    ]);
    const searchAfterRestart = ok(await as(bob, "engine", "searchMessages", JSON.stringify({ query: "tecture roadm" }))) as {
      messages: StoredMessage[];
    };
    expect(searchAfterRestart.messages).toHaveLength(1);

    await aliceDaemon.stop();
    await bobDaemon.stop();

    // Restore backup into a separate home and verify automatic migration from restored Format 1 snapshot into messages.sqlite.
    const restoredHome = home("sqlite-restored-alice");
    ok(await ghostly(["--home", restoredHome, "profile", "restore", backupFile, "restored", "--use"], {
      env: { ...netEnv, GHOSTLY_BACKUP_PASSPHRASE: BACKUP_PASS },
    }));
    const restoredSearch = ok(
      await ghostly(["--home", restoredHome, "engine", "searchMessages", JSON.stringify({ query: "metryalpha4" })], { env: netEnv }),
    ) as { messages: StoredMessage[] };
    expect(restoredSearch.messages.map((m) => m.id)).toEqual([m1]);
    expect(existsSync(join(restoredHome, "profiles", "restored", "db", MESSAGES_SQLITE))).toBe(true);
    expect(snapshotMessagesRecords(join(restoredHome, "profiles", "restored", "db"))?.records ?? []).toEqual([]);

    // clearProfileData empties messages.sqlite and messages_fts cleanly.
    ok(await ghostly(["--home", restoredHome, "engine", "clearProfileData", "--yes", "--force"], { env: netEnv }));
    const clearedSearch = ok(
      await ghostly(["--home", restoredHome, "engine", "searchMessages", JSON.stringify({ query: "metryalpha4" })], { env: netEnv }),
    ) as { messages: StoredMessage[] };
    expect(clearedSearch.messages).toEqual([]);
  });

  it("upgrades legacy unsealed Format 3 (rows.db + journal.bin) CLI profiles automatically and idempotently across multiple restarts", async () => {
    const dir = home("sqlite-legacy-unsealed");
    const paths = createProfile(dir, "default", { existing: true });
    const link = makePairedLink("chat-legacy-1", "LegacyPeer");

    // Seed a real legacy Format 3 profile (`rows.db` + `snapshot.bin` + uncompacted `journal.bin` edits/deletes/adds).
    const legacy = await openPersistentIndexedDb(paths.db);
    const idb = await openDb();

    const runLegacyTx = (stores: string[], work: (tx: IDBTransaction) => void) =>
      new Promise<void>((resolve, reject) => {
        const tx = idb.transaction(stores, "readwrite");
        work(tx);
        tx.oncomplete = () => resolve();
        tx.onerror = tx.onabort = () => reject(tx.error);
      });

    await runLegacyTx([STORES.links, STORES.settings, STORES.messages], (tx) => {
      tx.objectStore(STORES.links).put(link);
      tx.objectStore(STORES.settings).put({ online: false, nick: "LegacyBot", relays: [], iceServers: [], mints: [], mintsInitialized: true }, "settings");
      const m = tx.objectStore(STORES.messages);
      m.put({ linkId: link.id, id: "peer_1", text: "Legacy folded message alpha", sender: "peer", timestamp: 1_000, via: "datalink", wireId: "w-leg-1" } satisfies StoredMessage);
      m.put({ linkId: link.id, id: "me_2", text: "Original before journal edit", sender: "me", delivery: "delivered", timestamp: 2_000, via: "datalink" } satisfies StoredMessage);
      m.put({ linkId: link.id, id: "me_pay", text: "Sent 500 sat", sender: "me", delivery: "delivered", timestamp: 2_200, via: "datalink", paymentId: "pay-leg-2" } satisfies StoredMessage);
      m.put({ linkId: link.id, id: "peer_gone", text: "Deleted in journal before upgrade", sender: "peer", timestamp: 2_500, via: "datalink" } satisfies StoredMessage);
    });
    await legacy.compact();
    expect(existsSync(join(paths.db, "rows.db"))).toBe(true);
    expect(snapshotMessagesRecords(paths.db)?.onDisk).toBe(true);

    // Leave uncompacted mutations in journal.bin.
    await runLegacyTx([STORES.messages], (tx) => {
      const m = tx.objectStore(STORES.messages);
      m.put({ linkId: link.id, id: "me_2", text: "Journal-edited message beta99", sender: "me", delivery: "delivered", timestamp: 2_000, via: "datalink" } satisfies StoredMessage);
      m.delete([link.id, "peer_gone"]);
      m.put({
        linkId: link.id,
        id: "peer_3",
        text: "Journal-appended reply gamma77",
        sender: "peer",
        timestamp: 3_000,
        via: "datalink",
        replyTo: { id: "w-leg-1", messageId: "peer_1", snippet: "Legacy folded message alpha", from: "peer" },
      } satisfies StoredMessage);
    });
    idb.close();
    await legacy.close();

    // Boot 1: automatic migration into messages.sqlite + sweep of legacy STORES.messages (imported once, never twice).
    const importSpy = vi.spyOn(legacyMod, "importLegacyCliMessages");
    const rt1 = await startRuntime(paths, { offline: true });
    runtimes.push(rt1);
    expect(importSpy).toHaveBeenCalledTimes(1);
    expect(rt1.messageStore).not.toBeNull();
    expect(rt1.messageStore!.isMigratedFromLegacy()).toBe(true);
    expect(rt1.messageStore!.ftsRowCount()).toBe(3);

    // Legacy snapshot.bin no longer mirrors STORES.messages, and rows.db has 0 message tree entries left.
    expect(snapshotMessagesRecords(paths.db)?.records ?? []).toEqual([]);
    expect(snapshotMessagesRecords(paths.db)?.onDisk).toBeUndefined();
    const { DatabaseSync } = await import("node:sqlite");
    const checkRowsDb = new DatabaseSync(join(paths.db, "rows.db"), { readOnly: true });
    try {
      const msgTrees = checkRowsDb.prepare("SELECT count(*) AS n FROM trees WHERE db = 'ghostly' AND store = 'messages'").get() as { n: number };
      expect(Number(msgTrees.n)).toBe(0);
    } finally {
      checkRowsDb.close();
    }

    const expectedTexts = [
      ["peer_1", "Legacy folded message alpha"],
      ["me_2", "Journal-edited message beta99"],
      ["me_pay", "Sent 500 sat"],
      ["peer_3", "Journal-appended reply gamma77"],
    ];
    expect((await rt1.server.node.getMessages(link.id)).map((m) => [m.id, m.text])).toEqual(expectedTexts);
    expect((await rt1.server.node.searchMessages({ query: "edited message beta" })).messages.map((m) => m.id)).toEqual(["me_2"]);
    expect(await rt1.server.node.chatsFound({ query: "appended reply gamma", linkIds: [link.id] })).toEqual([link.id]);
    expect((await rt1.storagePort.findByPaymentId(link.id, "pay-leg-2"))?.id).toBe("me_pay");
    expect((await rt1.storagePort.findByReplyTo(link.id, "peer_1")).map((m) => m.id)).toEqual(["peer_3"]);

    // Add a post-migration message, then restart twice more to prove idempotency.
    await rt1.storagePort.putMessage({
      linkId: link.id,
      id: "me_4",
      text: "Written natively in SQLite delta55",
      sender: "me",
      delivery: "sent",
      timestamp: 4_000,
      via: "datalink",
    });
    await rt1.close();
    runtimes.pop();

    for (let boot = 2; boot <= 3; boot++) {
      const rt = await startRuntime(paths, { offline: true });
      runtimes.push(rt);
      expect(importSpy).toHaveBeenCalledTimes(1);
      expect((await rt.server.node.getMessages(link.id)).map((m) => m.id)).toEqual(["peer_1", "me_2", "me_pay", "peer_3", "me_4"]);
      expect((await rt.server.node.searchMessages({ query: "delta55" })).messages.map((m) => m.id)).toEqual(["me_4"]);
      expect((await rt.server.node.searchMessages({ query: "Deleted in journal" })).messages).toEqual([]);
      expect(journalHasMessagesOp(paths.db)).toBe(false);
      await rt.close();
      runtimes.pop();
    }
  });

  it("upgrades legacy passphrase-sealed CLI profiles into encrypted messages.sqlite with zero plaintext on disk, search parity, lock safety, and idempotent restarts", async () => {
    const dir = home("sqlite-legacy-sealed");
    const paths = createProfile(dir, "sealed-bot", { existing: true });
    const secretPhrase = "top-secret-classified-migration-phrase-8844";
    const link = makePairedLink("chat-sealed-1", "SealedPeer");

    // 1. Create `<profile>/profile-key.json` and seed sealed link + legacy messages in rows.db/journal.bin.
    const { record, key } = await createProfileKey(PROFILE_PASS, "sealed-bot");
    writeFileSync(join(paths.dir, PROFILE_KEY_FILE), JSON.stringify(record), { mode: 0o600 });
    setDataKey(key);
    const sealedLink = await sealRow(STORES.links, link);

    const legacy = await openPersistentIndexedDb(paths.db);
    const idb = await openDb();
    await new Promise<void>((resolve, reject) => {
      const tx = idb.transaction([STORES.links, STORES.settings, STORES.messages], "readwrite");
      tx.objectStore(STORES.links).put(sealedLink);
      tx.objectStore(STORES.settings).put({ online: false, nick: "SealedBot", relays: [], iceServers: [], mints: [], mintsInitialized: true }, "settings");
      tx.objectStore(STORES.messages).put({
        linkId: link.id,
        id: "peer_s1",
        text: `Confidential payload: ${secretPhrase}`,
        sender: "peer",
        timestamp: 1_500,
        via: "datalink",
        wireId: "w-sealed-1",
      } satisfies StoredMessage);
      tx.objectStore(STORES.messages).put({
        linkId: link.id,
        id: "me_s2",
        text: "Second sealed message with café accent",
        sender: "me",
        delivery: "delivered",
        timestamp: 2_500,
        via: "datalink",
      } satisfies StoredMessage);
      tx.oncomplete = () => resolve();
      tx.onerror = tx.onabort = () => reject(tx.error);
    });
    await legacy.compact();
    idb.close();
    await legacy.close();
    dropDataKey();

    // 2. Missing or wrong passphrase refuses before opening or migrating anything.
    await expect(startRuntime(paths, { offline: true })).rejects.toThrow(/locked/i);
    await expect(startRuntime(paths, { offline: true, passphrase: "wrong passphrase entirely 123" })).rejects.toThrow(/Wrong passphrase/);
    expect(existsSync(join(paths.db, MESSAGES_SQLITE))).toBe(false);

    // 3. Correct passphrase unlocks, migrates into sealed messages.sqlite (FTS strictly empty), and scrubs legacy rows.db!
    const rt1 = await startRuntime(paths, { offline: true, passphrase: PROFILE_PASS });
    runtimes.push(rt1);
    expect(rt1.messageStore?.sealed).toBe(true);
    expect(rt1.messageStore?.ftsRowCount()).toBe(0);

    // Verify zero plaintext leakage across EVERY file in `<profile>/db/` (snapshot.bin, rows.db, messages.sqlite, WAL/SHM).
    for (const file of readdirSync(paths.db)) {
      const bytes = readFileSync(join(paths.db, file));
      expect(bytes.includes(Buffer.from(secretPhrase, "utf8")), `UTF-8 secret leaked in ${file}`).toBe(false);
      expect(bytes.includes(Buffer.from(secretPhrase, "utf16le")), `UTF-16LE secret leaked in ${file}`).toBe(false);
      expect(bytes.includes(Buffer.from(link.seedB64, "utf8")), `Link seed leaked in ${file}`).toBe(false);
    }

    // 100% fidelity on decrypted link + messages + search parity while unlocked.
    expect(rt1.server.node.getState().links.map((l) => l.id)).toEqual([link.id]);
    expect((await rt1.server.node.getMessages(link.id)).map((m) => m.id)).toEqual(["peer_s1", "me_s2"]);
    expect((await rt1.server.node.searchMessages({ query: "migration-phrase-8844" })).messages.map((m) => m.id)).toEqual(["peer_s1"]);
    expect((await rt1.server.node.searchMessages({ query: "cafe accent" })).messages.map((m) => m.id)).toEqual(["me_s2"]);
    expect(await rt1.server.node.chatsFound({ query: "migration-phrase", linkIds: [link.id] })).toEqual([link.id]);
    expect((await rt1.storagePort.findByWireId(link.id, "w-sealed-1")).map((m) => m.id)).toEqual(["peer_s1"]);
    expect(rt1.messageStore?.ftsRowCount()).toBe(0);

    // Locking via dropDataKey immediately locks SqliteMessageStore in memory.
    dropDataKey();
    expect(rt1.messageStore?.locked).toBe(true);
    await expect(rt1.server.node.searchMessages({ query: "cafe" })).rejects.toThrow(/locked/i);

    await rt1.close();
    runtimes.pop();

    // 4. Subprocess CLI commands with GHOSTLY_PROFILE_PASSPHRASE: idempotent restart + backup refusal without passphrase + encrypted backup round-trip.
    const missingPass = await ghostly(["--home", dir, "--profile", "sealed-bot", "chat", "list"], { env: netEnv });
    expect(error(missingPass, "refused", 1).message).toMatch(/locked/i);

    const sealedEnv = { ...netEnv, GHOSTLY_PROFILE_PASSPHRASE: PROFILE_PASS };
    const subSearch = ok(
      await ghostly(["--home", dir, "--profile", "sealed-bot", "engine", "searchMessages", JSON.stringify({ query: "migration-phrase-8844" })], { env: sealedEnv }),
    ) as { messages: StoredMessage[] };
    expect(subSearch.messages.map((m) => m.id)).toEqual(["peer_s1"]);

    const refusedPlainBackup = await ghostly(
      ["--home", dir, "--profile", "sealed-bot", "profile", "backup", "--out", join(dir, "plain.bak"), "--no-passphrase"],
      { env: sealedEnv },
    );
    expect(error(refusedPlainBackup, "refused", 1).message).toMatch(/encrypted/i);

    const encBackup = join(dir, "sealed.ghostly-backup");
    ok(await ghostly(["--home", dir, "--profile", "sealed-bot", "profile", "backup", "--out", encBackup], {
      env: { ...sealedEnv, GHOSTLY_BACKUP_PASSPHRASE: BACKUP_PASS },
    }));
    const restoredSealedHome = home("sqlite-restored-from-sealed");
    ok(await ghostly(["--home", restoredSealedHome, "profile", "restore", encBackup, "unpacked", "--use"], {
      env: { ...netEnv, GHOSTLY_BACKUP_PASSPHRASE: BACKUP_PASS },
    }));
    const unpackedHistory = ok(
      await ghostly(["--home", restoredSealedHome, "chat", "history", "SealedPeer"], { env: netEnv }),
    ).messages as { id: string }[];
    expect(unpackedHistory.map((m) => m.id)).toEqual(["peer_s1", "me_s2"]);
  });

  it("falls back cleanly when node:sqlite is unavailable, and refuses to open an existing messages.sqlite without node:sqlite", async () => {
    const fallbackHome = home("sqlite-unavailable-fallback");
    const fallbackPaths = profilePaths(fallbackHome, "default");
    mkdirSync(fallbackPaths.db, { recursive: true, mode: 0o700 });

    const spy = vi.spyOn(rowsMod, "loadSqlite").mockResolvedValue(null);
    try {
      const opened = await openCliMessageStore(fallbackPaths);
      expect(opened.sqliteStore).toBeNull();
      opened.releaseKeys();

      // With an existing messages.sqlite on disk, refuses naming Node 22.13+ rather than silently starting empty.
      writeFileSync(join(fallbackPaths.db, MESSAGES_SQLITE), "sqlite-placeholder", { mode: 0o600 });
      await expect(openCliMessageStore(fallbackPaths)).rejects.toThrow(/needs Node 22\.13 or newer/);
      rmSync(join(fallbackPaths.db, MESSAGES_SQLITE), { force: true });

      // Full runtime boots cleanly on the IDB fallback when node:sqlite is unavailable.
      const rt = await startRuntime(fallbackPaths, { offline: true });
      runtimes.push(rt);
      expect(rt.messageStore).toBeNull();
      expect(existsSync(join(fallbackPaths.db, MESSAGES_SQLITE))).toBe(false);
    } finally {
      spy.mockRestore();
    }
  });
});
