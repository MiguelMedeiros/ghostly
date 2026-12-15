import { appendFileSync, cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, truncateSync, utimesSync, writeFileSync } from "node:fs";
import { connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { open as openFile, type FileHandle } from "node:fs/promises";
import { deserialize, serialize, setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { keyOrder, openPersistentIndexedDb, peekStores, type PersistentIndexedDb } from "../src/runtime/storage";
import { openSqliteMessageStore } from "../src/runtime/messageStoreSqlite";
import { loadSqlite } from "../src/runtime/rows";
import { openTreeFile, openTreeReader, TreeFile } from "../src/runtime/sqlTree";
// covers: headless.storage

/** Every disk sync the store asks for, and those of them that held the thread. */
const syncs = vi.hoisted(() => ({ count: 0, onThread: 0 }));
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return {
    ...fs,
    fsyncSync: (fd: number) => { syncs.count++; syncs.onThread++; fs.fsyncSync(fd); disk.synced++; },
    fsync: (fd: number, done: (error: NodeJS.ErrnoException | null) => void) => {
      syncs.count++;
      if (faults.sync) return void setTimeout(() => done(Object.assign(new Error("EIO: i/o error, fsync"), { code: "EIO" })), disk.syncMs);
      const end = (error: NodeJS.ErrnoException | null) => { disk.synced++; done(error); };
      const go = () => fs.fsync(fd, (error) => (disk.syncMs ? setTimeout(() => end(error), disk.syncMs) : end(error)));
      if (disk.held) void disk.held.then(go); else go();
    },
    readFileSync: ((path: string, ...rest: unknown[]) => { reads.before?.(String(path)); return (fs.readFileSync as (...args: unknown[]) => unknown)(path, ...rest); }) as typeof fs.readFileSync,
    renameSync: (from: string, to: string) => {
      disk.beforeRename?.(to);
      if (faults.next[0] === "rename") faults.next.shift();
      else if (!faults.rename) return fs.renameSync(from, to);
      throw new Error("ENOSPC: no space left on device");
    },
    writeSync: (fd: number, bytes: Buffer, at = 0) => {
      if (faults.next[0] === "write") {
        faults.next.shift();
        throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC", errno: -28, syscall: "write" });
      }
      if (faults.full) {
        // A disk filling up: it takes what fits, then refuses the rest.
        if (bytes.length - at >= 2) return fs.writeSync(fd, bytes, at, (bytes.length - at) >> 1);
        throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC", errno: -28, syscall: "write" });
      }
      if (!faults.short || bytes.length - at < 2) return fs.writeSync(fd, bytes, at);
      faults.short = false;
      return fs.writeSync(fd, bytes, at, (bytes.length - at) >> 1);
    },
  };
});

/**
 * What the disk does wrong when a test asks: a rename that fails, one write that takes only half of its bytes, a full
 * disk, a sync off the thread that fails. `next`: the calls that fail once each, in this order (the others between go).
 */
const faults = vi.hoisted(() => ({ rename: false, short: false, full: false, sync: false, next: [] as ("rename" | "write")[] }));
/** Called before each synchronous read of a file: what another process does to the store between two of them. */
const reads = vi.hoisted(() => ({ before: undefined as ((path: string) => void) | undefined }));
afterEach(() => { reads.before = undefined; });
/**
 * How long a sync off the thread takes, at least: a slow disk's (a test's own; 0, as fast as this one is), and what it
 * waits for first, when a test holds it. And the syncs done. `beforeRename`, when a test sets it, runs before each rename.
 */
const disk = vi.hoisted(() => ({ syncMs: 0, held: null as Promise<void> | null, synced: 0, snapshotSync: null as (() => Promise<void>) | null, beforeRename: null as ((to: string) => void) | null }));
/** A fold's snapshot is synced through its own file handle: `disk.snapshotSync`, when a test sets it, runs first. */
vi.mock("node:fs/promises", async (original) => {
  const fsp = await original<typeof import("node:fs/promises")>();
  return {
    ...fsp,
    open: async (...args: Parameters<typeof fsp.open>) => {
      const handle = await fsp.open(...args);
      if (!String(args[0]).endsWith("snapshot.bin.tmp")) return handle;
      const sync = handle.sync.bind(handle);
      return Object.assign(handle, { sync: async () => { await disk.snapshotSync?.(); return sync(); } });
    },
  };
});

const opened: PersistentIndexedDb[] = [];
// A store left open keeps journaling every later test's transactions (the classes it hooks are shared): close them.
afterEach(async () => { await Promise.all(opened.splice(0).map((store) => store.close())); });

async function open(dir: string) {
  const store = await openPersistentIndexedDb(dir);
  opened.push(store);
  return store.factory;
}

function db(factory: IDBFactory, name = "ghostly", version = 1): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = factory.open(name, version);
    request.onupgradeneeded = () => {
      const d = request.result;
      if (!d.objectStoreNames.contains("messages")) d.createObjectStore("messages", { keyPath: ["linkId", "id"] }).createIndex("byLink", "linkId");
      if (!d.objectStoreNames.contains("settings")) d.createObjectStore("settings");
      if (!d.objectStoreNames.contains("log")) d.createObjectStore("log", { autoIncrement: true });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function tx(d: IDBDatabase, stores: string[], work: (s: Record<string, IDBObjectStore>) => void, options?: IDBTransactionOptions): Promise<void> {
  const t = d.transaction(stores, "readwrite", options);
  work(Object.fromEntries(stores.map((n) => [n, t.objectStore(n)])));
  return new Promise((resolve, reject) => { t.oncomplete = () => resolve(); t.onabort = t.onerror = () => reject(t.error); });
}

const read = <T>(request: IDBRequest<T>) => new Promise<T>((resolve, reject) => { request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error); });

const folder = () => mkdtempSync(join(tmpdir(), "ghostly-storage-"));

describe("persistent IndexedDB", () => {
  it("keeps what a committed transaction wrote, across a crash (no close), with its indexes", async () => {
    const dir = folder();
    const first = await db(await open(dir));
    await tx(first, ["messages", "settings"], (s) => {
      s.messages.put({ linkId: "a", id: "1", text: "one" });
      s.messages.put({ linkId: "b", id: "2", text: "two" });
      s.messages.put({ linkId: "a", id: "3", text: "three", bytes: new Uint8Array([1, 2, 3]) });
      s.settings.put({ online: true, relays: ["http://127.0.0.1:1"] }, "settings");
    });
    await tx(first, ["messages"], (s) => { s.messages.delete(["b", "2"]); });

    const second = await db(await open(dir));
    const byLink = await read(second.transaction("messages").objectStore("messages").index("byLink").getAll("a"));
    expect(byLink.map((m: { text: string }) => m.text)).toEqual(["one", "three"]);
    expect((byLink[1] as { bytes: Uint8Array }).bytes).toEqual(new Uint8Array([1, 2, 3]));
    expect(await read(second.transaction("messages").objectStore("messages").count())).toBe(2);
    expect(await read(second.transaction("settings").objectStore("settings").get("settings"))).toEqual({ online: true, relays: ["http://127.0.0.1:1"] });
  });

  it("leaves a relaxed transaction's sync to the next transaction, or to a second later: it is on disk either way", async () => {
    const dir = folder();
    const d = await db(await open(dir));
    const relaxed = (value: string, key: string) => {
      const t = d.transaction("settings", "readwrite", { durability: "relaxed" });
      t.objectStore("settings").put(value, key);
      return new Promise<void>((resolve) => { t.oncomplete = () => resolve(); });
    };
    let before = syncs.count;
    await relaxed("sending", "seen:m1");
    await relaxed("sent", "seen:m1");
    expect(syncs.count - before).toBe(0);
    // Written all the same: a process that dies now has lost neither.
    const journal = readFileSync(join(dir, "journal.bin"));
    expect(journal.includes("sent")).toBe(true);

    // The next transaction syncs before it says `complete`, as every one did: the relaxed entries go with it.
    await tx(d, ["messages"], (s) => { s.messages.put({ linkId: "a", id: "m1", text: "hello" }); });
    expect(syncs.count - before).toBe(1);

    // With no transaction after it, a relaxed one is synced within a second, once, and off the thread: a sync in place
    // held the whole daemon as long as a busy disk took (1 to 2 s while a file came in).
    before = syncs.count;
    const onThread = syncs.onThread, synced = disk.synced;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      await relaxed("delivered", "seen:m1");
      await relaxed("yes", "seen:m2");
      expect(syncs.count - before).toBe(0);
      vi.advanceTimersByTime(1_000);
      expect(syncs.count - before).toBe(1);
      expect(syncs.onThread - onThread).toBe(0);
      vi.advanceTimersByTime(5_000);
      expect(syncs.count - before).toBe(1);
    } finally { vi.useRealTimers(); }
    // Once that sync is done, a later relaxed entry gets one of its own a second after it.
    await vi.waitFor(() => expect(disk.synced - synced).toBe(1));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      await relaxed("later", "seen:m3");
      vi.advanceTimersByTime(1_000);
      expect(syncs.count - before).toBe(2);
      expect(syncs.onThread - onThread).toBe(0);
    } finally { vi.useRealTimers(); }

    // Crash: all of it is there.
    const again = await db(await open(dir));
    expect(await read(again.transaction("settings").objectStore("settings").get("seen:m1"))).toBe("delivered");
    expect(await read(again.transaction("settings").objectStore("settings").get("seen:m2"))).toBe("yes");
    expect(await read(again.transaction("messages").objectStore("messages").get(["a", "m1"]))).toMatchObject({ text: "hello" });
  });

  it("lets the transactions that commit while a sync runs share the next one, each `complete` after its entry is synced", async () => {
    const dir = folder();
    const store = await openPersistentIndexedDb(dir); opened.push(store);
    const d = await db(store.factory);
    // The snapshot the new database's stores asked for is written a page at a time: the transactions below come after it.
    await store.flush();
    // A disk that takes 10 ms a sync (#597's): one per transaction, one after another, held 8 sends in flight to the pace of 1.
    disk.syncMs = 10;
    // The first sync is held until the other 7 have committed (journaled, their `complete` not heard): a slow runner
    // commits them more than 10 ms apart, and one that commits after the sync ended has a third one to itself.
    let release = () => {};
    disk.held = new Promise<void>((resolve) => { release = resolve; });
    const journal = join(dir, "journal.bin");
    const before = syncs.count, done = disk.synced;
    // The syncs finished when each transaction's `complete` came: never before the one that covers it.
    const heard: number[] = [];
    try {
      const all = Promise.all(Array.from({ length: 8 }, (_, at) => tx(d, ["messages"], (s) => { s.messages.put({ linkId: "a", id: `m${at}`, text: `text ${at}` }); })
        .then(() => { heard.push(disk.synced - done); })));
      for (const until = Date.now() + 5_000; Date.now() < until && !(existsSync(journal) && readFileSync(journal).includes("text 7"));) {
        await new Promise((resolve) => setTimeout(resolve, 1));
      }
      expect(heard).toEqual([]);
      release();
      await all;
    } finally { release(); disk.held = null; disk.syncMs = 0; }
    expect(syncs.count - before).toBeLessThanOrEqual(2);
    expect(heard[0]).toBeGreaterThanOrEqual(1);
    expect(heard[heard.length - 1]).toBe(syncs.count - before);

    // Crash: all of it is there.
    const again = await db(await open(dir));
    expect(await read(again.transaction("messages").objectStore("messages").count())).toBe(8);
  });

  it("folds the store into a snapshot before the `complete`s go when a sync fails", async () => {
    const dir = folder();
    const d = await db(await open(dir));
    await tx(d, ["settings"], (s) => { s.settings.put("before", "a"); });
    const lines: string[] = [];
    const errors = vi.spyOn(process.stderr, "write").mockImplementation((line) => { lines.push(String(line)); return true; });
    // A slow sync that fails, and a second transaction that commits while it runs: neither hears `complete` before the
    // snapshot holds it (the journal it took the place of is gone by then).
    const journalAt: boolean[] = [];
    faults.sync = true;
    disk.syncMs = 10;
    try {
      await Promise.all(["b", "c"].map((key) => tx(d, ["settings"], (s) => { s.settings.put("after", key); }).then(() => { journalAt.push(existsSync(join(dir, "journal.bin"))); })));
    } finally { faults.sync = false; disk.syncMs = 0; errors.mockRestore(); }
    expect(lines).toEqual([expect.stringContaining("EIO: i/o error, fsync")]);
    expect(journalAt).toEqual([false, false]);
    const again = await db(await open(dir));
    expect(await read(again.transaction("settings").objectStore("settings").getAll())).toEqual(["before", "after", "after"]);
  });

  it("drops an aborted transaction", async () => {
    const dir = folder();
    const first = await db(await open(dir));
    const t = first.transaction(["messages"], "readwrite");
    t.objectStore("messages").put({ linkId: "a", id: "1", text: "never" });
    await new Promise<void>((resolve) => { t.onabort = () => resolve(); t.abort(); });
    const second = await db(await open(dir));
    expect(await read(second.transaction("messages").objectStore("messages").count())).toBe(0);
  });

  it("lets go of a transaction once it ended: a daemon does not keep every transaction it ran", async () => {
    const d = await db(await open(folder()));
    for (let i = 0; i < 40; i++) await tx(d, ["messages"], (s) => { s.messages.put({ linkId: "a", id: String(i), text: "x".repeat(1000) }); });
    for (let i = 0; i < 20; i++) await read(d.transaction("messages").objectStore("messages").count());
    const aborted = d.transaction(["messages"], "readwrite");
    aborted.objectStore("messages").put({ linkId: "a", id: "never", text: "never" });
    await new Promise<void>((resolve) => { aborted.onabort = () => resolve(); aborted.abort(); });
    await new Promise((resolve) => setTimeout(resolve, 20));
    // fake-indexeddb's own list of the database's transactions: each one kept holds its requests and rollback log.
    expect((d as unknown as { _rawDatabase: { transactions: unknown[] } })._rawDatabase.transactions).toHaveLength(0);
    expect(await read(d.transaction("messages").objectStore("messages").count())).toBe(40);
  });

  it("runs a burst of 5,000 reads with a write among them in about linear time, in order, and answers a socket meanwhile", async () => {
    const dir = folder();
    const d = await db(await open(dir));
    await tx(d, ["settings"], (s) => { s.settings.put("before", "state"); });
    const server = createServer((socket) => socket.end("pong"));
    await new Promise<void>((resolve) => server.listen(join(dir, "daemon.sock"), resolve));
    try {
      // fake-indexeddb's own scheduler started one transaction per pass and checked each against all the others: this
      // burst held the event loop for 36 s here (2,000 reads around a write: 19 s).
      const started = performance.now();
      const get = () => read(d.transaction("settings").objectStore("settings").get("state"));
      const first = Array.from({ length: 2500 }, get);
      const write = tx(d, ["settings"], (s) => { s.settings.put("after", "state"); });
      const second = Array.from({ length: 2500 }, get);
      const answered = new Promise<number>((resolve) => {
        const socket = connect(join(dir, "daemon.sock"));
        socket.on("data", () => { resolve(performance.now() - started); socket.destroy(); });
      });
      const [before, , after] = await Promise.all([Promise.all(first), write, Promise.all(second)]);
      const took = performance.now() - started;
      // The reads made before the write see what was there; the ones made after it wait for it and see what it wrote.
      expect(new Set(before)).toEqual(new Set(["before"]));
      expect(new Set(after)).toEqual(new Set(["after"]));
      expect(took).toBeLessThan(1000);
      expect(await answered).toBeLessThan(1000);
    } finally { server.close(); }
  }, 120_000);

  it("runs a write queued behind reads that asked for nothing, with no other transaction to come after it", async () => {
    // A transaction with no request ends inside its own start: it took its store for the pass first, so the write after
    // it waited, and no end came to start it. A one-shot's engine wrote its stop so: it waited for the next transaction,
    // and the close that came instead spun 5 s on one core for it (a `chat history` of 0.6 s took 5.8 s).
    const dir = folder();
    const store = await openPersistentIndexedDb(dir);
    opened.push(store);
    const d = await db(store.factory);
    d.transaction("settings");
    d.transaction("settings");
    const write = tx(d, ["settings"], (s) => { s.settings.put({ at: 1 }, "departedAtStop"); });
    const stuck = new Promise<string>((resolve) => setTimeout(() => resolve("stuck"), 1000));
    expect(await Promise.race([write.then(() => "written"), stuck])).toBe("written");
    await store.close();

    const again = await db(await open(dir));
    expect(await read(again.transaction("settings").objectStore("settings").get("departedAtStop"))).toEqual({ at: 1 });
  });

  it("replays clears and range deletes, and keeps the key generator", async () => {
    const dir = folder();
    const first = await db(await open(dir));
    await tx(first, ["log", "messages"], (s) => {
      for (let i = 0; i < 5; i++) s.log.add({ i });
      s.messages.put({ linkId: "a", id: "1" });
      s.messages.put({ linkId: "a", id: "2" });
      s.messages.put({ linkId: "c", id: "9" });
    });
    await tx(first, ["log", "messages"], (s) => {
      s.log.delete(IDBKeyRange.bound(2, 4));
      s.messages.delete(IDBKeyRange.bound(["a", ""], ["a", "￿"]));
    });
    const second = await db(await open(dir));
    expect(await read(second.transaction("log").objectStore("log").getAllKeys())).toEqual([1, 5]);
    await tx(second, ["log", "settings"], (s) => { s.log.add({ i: 6 }); s.settings.clear(); });
    expect(await read(second.transaction("log").objectStore("log").getAllKeys())).toEqual([1, 5, 6]);
    expect(await read(second.transaction("messages").objectStore("messages").getAllKeys())).toEqual([["c", "9"]]);
  });

  it("replays a long journal after a crash in time linear in its length, indexes right", async () => {
    // What a daemon killed mid-chat leaves: every message written, then each one written again (a status, a receipt).
    const crashed = async (n: number) => {
      const dir = folder();
      const store = await openPersistentIndexedDb(dir);
      (await db(store.factory)).close();
      await store.close();
      const entry = (ops: unknown[]) => { const body = serialize(ops); const header = Buffer.alloc(4); header.writeUInt32BE(body.length); return Buffer.concat([header, body]); };
      const put = (linkId: string, id: number) => ({ db: "ghostly", store: "messages", kind: "put", key: [linkId, String(id)], value: { linkId, id: String(id), text: "x".repeat(20) } });
      const journal: Buffer[] = [];
      for (let i = 0; i < n; i++) journal.push(entry([put("a", i)]));
      for (let i = 0; i < n; i++) journal.push(entry([put("a", i)]));
      journal.push(entry([{ db: "ghostly", store: "messages", kind: "delete", key: ["a", "0"] }, put("b", 1)]));
      writeFileSync(join(dir, "journal.bin"), Buffer.concat(journal));
      return dir;
    };
    const start = async (dir: string) => {
      const started = performance.now();
      const store = await openPersistentIndexedDb(dir);
      return { took: performance.now() - started, store };
    };
    // A journal 4 times as long, in the same run: a replay that walks the store or an index at each write (#1640) takes
    // about 16 times as long, one that does not at most 4. Not a time of its own: a busy CI runner took 2.3 s for a start
    // of 0.1 s on a desktop. The best of 3 each: a pause of the runner lengthens one start, not every one. Both journals
    // stay under the megabyte a start folds past (short texts): the two starts take the same path.
    const n = 2000;
    let short = Infinity, long = Infinity, last: PersistentIndexedDb | undefined;
    for (let round = 0; round < 3; round++) {
      const a = await start(await crashed(n / 4));
      await a.store.close();
      short = Math.min(short, a.took);
      const b = await start(await crashed(n));
      long = Math.min(long, b.took);
      await last?.close();
      last = b.store;
    }
    opened.push(last!);
    const second = await db(last!.factory);
    const messages = second.transaction("messages").objectStore("messages");
    expect(await read(messages.count())).toBe(n);
    expect(await read(messages.index("byLink").count("a"))).toBe(n - 1);
    expect(await read(messages.index("byLink").getAllKeys("b"))).toEqual([["b", "1"]]);
    expect(long / short).toBeLessThan(8);
  }, 60_000);

  it("ignores a torn last journal entry (the process died mid-write)", async () => {
    const dir = folder();
    const store = await openPersistentIndexedDb(dir); opened.push(store);
    const first = await db(store.factory);
    await tx(first, ["messages"], (s) => { s.messages.put({ linkId: "a", id: "1" }); });
    // The folder as the process left it: the store still open here folds on its own turns, in its own folder.
    await store.flush();
    const killed = folder();
    cpSync(dir, killed, { recursive: true });
    const header = Buffer.alloc(4); header.writeUInt32BE(1000);
    appendFileSync(join(killed, "journal.bin"), Buffer.concat([header, Buffer.from("partial")]));
    const second = await db(await open(killed));
    expect(await read(second.transaction("messages").objectStore("messages").count())).toBe(1);
  });

  it("stores Blobs as their bytes and gives them back as Blobs", async () => {
    const dir = folder();
    const store = await openPersistentIndexedDb(dir); opened.push(store);
    const first = await db(store.factory);
    await tx(first, ["settings"], (s) => { s.settings.put({ blob: new Blob(["hello"], { type: "text/plain" }) }, "file"); });
    await store.flush();
    const second = await db(await open(dir));
    const value = await read(second.transaction("settings").objectStore("settings").get("file")) as { blob: Blob };
    expect(value.blob).toBeInstanceOf(Blob);
    expect(value.blob.type).toBe("text/plain");
    expect(await value.blob.text()).toBe("hello");
  });

  it("keeps an upgrade and a deleted database", async () => {
    const dir = folder();
    const store = await openPersistentIndexedDb(dir); opened.push(store);
    const first = await db(store.factory, "ghostly", 1);
    first.close();
    const upgraded = await new Promise<IDBDatabase>((resolve) => {
      const request = store.factory.open("ghostly", 2);
      request.onupgradeneeded = () => request.result.createObjectStore("groups", { keyPath: "id" });
      request.onsuccess = () => resolve(request.result);
    });
    await tx(upgraded, ["groups"], (s) => { s.groups.put({ id: "g" }); });
    const other = await db(store.factory, "sdk-db");
    other.close();
    await new Promise<void>((resolve) => { const r = store.factory.deleteDatabase("sdk-db"); r.onsuccess = () => resolve(); });
    await store.flush();
    const factory = await open(dir);
    expect((await factory.databases()).map((d) => [d.name, d.version]).sort()).toEqual([["ghostly", 2]]);
    const again = await db(factory, "ghostly", 2);
    expect(await read(again.transaction("groups").objectStore("groups").get("g"))).toEqual({ id: "g" });
  });

  it("folds the journal into the snapshot when asked, owner-only files", async () => {
    const dir = folder();
    const store = await openPersistentIndexedDb(dir);
    const first = await db(store.factory);
    await tx(first, ["messages"], (s) => { s.messages.put({ linkId: "a", id: "1" }); });
    expect(store.journalBytes()).toBeGreaterThan(0);
    expect(statSync(join(dir, "journal.bin")).mode & 0o777).toBe(0o600);
    await store.compact();
    expect(store.journalBytes()).toBe(0);
    expect(statSync(join(dir, "snapshot.bin")).mode & 0o777).toBe(0o600);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    await store.close();
  });

  it("writes a fold's snapshot a page at a time, synced off the thread: the daemon answers while a large one is written", async () => {
    // Serialized whole and synced on the thread, the hourly fold of a profile with 100,000 notes in the event hub's
    // seen set held the daemon 218 ms (835 ms at 300,000): socket calls, relays and a call's frames waited.
    const dir = folder();
    const store = await openPersistentIndexedDb(dir);
    opened.push(store);
    const first = await db(store.factory);
    await tx(first, ["log", "messages"], (s) => {
      for (let i = 0; i < 3_000; i++) s.log.put(`delivered@${i}`);
      s.messages.put({ linkId: "a", id: "1" });
    });
    const onThread = syncs.onThread;
    // Turns of the event loop that run while the snapshot is half written.
    const partial = join(dir, "snapshot.bin.tmp");
    let during = 0, stop = false;
    const turn = () => { if (stop) return; if (existsSync(partial)) during++; setImmediate(turn); };
    turn();
    // A write that commits meanwhile waits behind the fold, and is on the disk after it.
    const folding = store.compact();
    const late = tx(first, ["log"], (s) => { s.log.put("late", 9_999); });
    await folding;
    await late;
    stop = true;
    expect(during).toBeGreaterThan(0);
    expect(syncs.onThread - onThread).toBe(0);
    expect(existsSync(partial)).toBe(false);

    // The folder as a process killed now leaves it: the snapshot and what came after it.
    const killed = folder();
    cpSync(dir, killed, { recursive: true });
    const second = await db(await open(killed));
    const log = () => second.transaction("log").objectStore("log");
    expect(await read(log().count())).toBe(3_001);
    expect(await read(log().get(3_000))).toBe("delivered@2999");
    expect(await read(log().get(9_999))).toBe("late");
    expect(await read(second.transaction("messages").objectStore("messages").get(["a", "1"]))).toEqual({ linkId: "a", id: "1" });
  });

  it("lets the writes that wait behind a fold share a sync off the thread, each `complete` once it is on the disk", async () => {
    // Each was synced in place, one by one: 800 writes that committed during the hourly fold held the daemon 2.9 s.
    const dir = folder();
    const store = await openPersistentIndexedDb(dir);
    opened.push(store);
    const d = await db(store.factory);
    await tx(d, ["messages"], (s) => { s.messages.put({ linkId: "a", id: "0" }); });
    await store.flush();
    let reached!: () => void, release!: () => void;
    const begun = new Promise<void>((resolve) => { reached = resolve; });
    disk.snapshotSync = () => { disk.snapshotSync = null; reached(); return new Promise<void>((resolve) => { release = resolve; }); };
    const onThread = syncs.onThread, before = syncs.count, done = disk.synced;
    // The syncs finished when each transaction's `complete` came: never before the one that covers it.
    const heard: number[] = [];
    let synced = () => {};
    try {
      const folding = store.compact();
      await begun;
      const writes = Array.from({ length: 50 }, (_, at) => tx(d, ["messages"], (s) => { s.messages.put({ linkId: "a", id: `m${at}`, text: `text ${at}` }); })
        .then(() => { heard.push(disk.synced - done); }));
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(heard).toEqual([]);
      // Their entries are written once the fold is done; with the syncs off the thread held, none may complete yet.
      disk.held = new Promise<void>((resolve) => { synced = resolve; });
      release();
      await folding;
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(heard).toEqual([]);
      disk.held = null;
      synced();
      await Promise.all(writes);
    } finally { release?.(); disk.held = null; synced(); disk.snapshotSync = null; }
    expect(syncs.onThread - onThread).toBe(0);
    expect(syncs.count - before).toBeLessThanOrEqual(3);
    expect(heard).toHaveLength(50);
    expect(Math.min(...heard)).toBeGreaterThanOrEqual(1);

    // A process killed now keeps all of them.
    const killed = folder();
    cpSync(dir, killed, { recursive: true });
    const again = await db(await open(killed));
    expect(await read(again.transaction("messages").objectStore("messages").count())).toBe(51);
  });

  it("keeps on close a write nobody waited for: the transaction made in the turn the process leaves", async () => {
    // The engine writes a removed chat, a new name or a service with `void db.…`. fake-indexeddb runs a transaction on
    // a later turn of the event loop: a one-shot command closed in the same turn, and its answer was never on disk.
    const dir = folder();
    const store = await openPersistentIndexedDb(dir);
    const first = await db(store.factory);
    await tx(first, ["settings"], (s) => { s.settings.put("bob", "name"); s.settings.put("a secret", "history"); });
    first.transaction(["settings"], "readwrite").objectStore("settings").put("Alice", "name");
    // One that begins when another ends, as a chat's messages go after its row.
    void tx(first, ["settings"], (s) => { s.settings.delete("history"); }).then(() => { first.transaction(["settings"], "readwrite").objectStore("settings").put(true, "gone"); });
    await store.close();

    const second = await db(await open(dir));
    const settings = () => second.transaction("settings").objectStore("settings");
    expect(await read(settings().get("name"))).toBe("Alice");
    expect(await read(settings().get("history"))).toBeUndefined();
    expect(await read(settings().get("gone"))).toBe(true);
  });

  it("brings a large store back from its snapshot in bulk, not record by record, and keeps it usable", async () => {
    const dir = folder();
    const store = await openPersistentIndexedDb(dir);
    const first = await db(store.factory);
    first.close();
    const upgraded = await new Promise<IDBDatabase>((resolve) => {
      const request = store.factory.open("ghostly", 2);
      request.onupgradeneeded = () => {
        const messages = request.transaction!.objectStore("messages");
        messages.createIndex("byLinkTime", ["linkId", "timestamp"]);
        messages.createIndex("byCard", "card.kind");
        request.result.createObjectStore("proofs", { keyPath: "secret" }).createIndex("byAmount", "amount", { unique: true });
      };
      request.onsuccess = () => resolve(request.result);
    });
    // Ids out of time order, as random ids are: the time index is not in the store's own order.
    await tx(upgraded, ["messages", "proofs", "log"], (s) => {
      for (let i = 0; i < 3000; i++) s.messages.put({ linkId: `chat-${i % 7}`, id: `m${(i * 7919) % 3000}`, timestamp: (i * 104729) % 100_000, ...(i % 500 ? {} : { card: { kind: "task" } }) });
      for (let i = 0; i < 50; i++) s.proofs.put({ secret: `s${i}`, amount: 50 - i });
      for (let i = 0; i < 3; i++) s.log.add({ i });
    });
    await store.compact();
    await store.close();

    const probe = await db(new (await import("fake-indexeddb")).IDBFactory());
    const rawStore = (probe.transaction("messages").objectStore("messages") as unknown as { _rawObjectStore: object })._rawObjectStore;
    const storeRecord = vi.spyOn(Object.getPrototypeOf(rawStore) as { storeRecord(...args: unknown[]): unknown }, "storeRecord");
    // Nor one checked `cmp` per key compared: these are strings, numbers and arrays of them, ordered directly.
    const cmp = vi.spyOn((await import("fake-indexeddb")).IDBFactory.prototype, "cmp");
    let again: IDBDatabase;
    try {
      const factory = await open(dir);
      expect(storeRecord.mock.calls.length).toBe(0);
      expect(cmp.mock.calls.length).toBe(0);
      cmp.mockRestore();
      again = await new Promise<IDBDatabase>((resolve) => { const request = factory.open("ghostly", 2); request.onsuccess = () => resolve(request.result); });
    } finally { storeRecord.mockRestore(); cmp.mockRestore(); }

    const messages = () => again.transaction("messages").objectStore("messages");
    expect(await read(messages().count())).toBe(3000);
    const chat3 = await read(messages().index("byLinkTime").getAll(IDBKeyRange.bound(["chat-3", -Infinity], ["chat-3", Infinity]))) as { timestamp: number }[];
    expect(chat3.map((m) => m.timestamp)).toEqual(chat3.map((m) => m.timestamp).sort((a, b) => a - b));
    expect(chat3).toHaveLength(Array.from({ length: 3000 }, (_, i) => i).filter((i) => i % 7 === 3).length);
    expect(await read(messages().index("byLink").getAllKeys("chat-0"))).toHaveLength(429);
    expect(await read(messages().index("byCard").count())).toBe(6);
    expect(await read(again.transaction("proofs").objectStore("proofs").index("byAmount").getAllKeys())).toEqual(Array.from({ length: 50 }, (_, i) => `s${49 - i}`));

    // Still a working tree: writes, deletes and a unique index's refusal after it.
    await tx(again, ["messages", "log"], (s) => {
      for (let i = 0; i < 500; i++) s.messages.delete([`chat-${i % 7}`, `m${(i * 7919) % 3000}`]);
      s.messages.put({ linkId: "chat-0", id: "new", timestamp: -1 });
      s.log.add({ i: 3 });
    });
    expect(await read(messages().count())).toBe(2501);
    expect((await read(messages().index("byLinkTime").get(IDBKeyRange.bound(["chat-0", -Infinity], ["chat-0", Infinity]))) as { id: string }).id).toBe("new");
    expect(await read(again.transaction("log").objectStore("log").getAllKeys())).toEqual([1, 2, 3, 4]);
    await expect(tx(again, ["proofs"], (s) => { s.proofs.put({ secret: "dup", amount: 7 }); })).rejects.toThrow();
  });

  it("orders stored keys as IndexedDB does, and leaves what it does not order itself to cmp", async () => {
    const { IDBFactory } = await import("fake-indexeddb");
    const factory = new IDBFactory(), cmp = vi.fn((a: unknown, b: unknown) => factory.cmp(a, b)), order = keyOrder(cmp);
    const plain: unknown[] = [-Infinity, -1, -0, 0, 0.5, 2, 10, Infinity, "", "10", "2", "a", "a\u0000", "ab", "b", "\ud83d\ude00", "\uffff",
      [], [0], [0, 0], [0, "a"], [1], ["a"], ["a", 1], ["a", "b"], ["a", [1]], ["a", [1, 2]], ["b"], [[]], [[], 1], [["a"]]];
    for (const a of plain) for (const b of plain) expect(order(a, b), `${JSON.stringify(a)} against ${JSON.stringify(b)}`).toBe(factory.cmp(a, b));
    expect(cmp).not.toHaveBeenCalled();
    // A date, bytes, and an array that holds one: cmp's, with the same answer.
    const other: unknown[] = [new Date(5), new Date(7), new Uint8Array([1, 2]).buffer, new Uint8Array([1, 3]).buffer, ["a", new Date(5)], ["a", new Date(7)], [new Uint8Array([9]).buffer]];
    for (const a of [...plain, ...other]) for (const b of other) {
      expect(order(a, b), `${String(a)} against ${String(b)}`).toBe(factory.cmp(a, b));
      expect(order(b, a), `${String(b)} against ${String(a)}`).toBe(factory.cmp(b, a));
    }
    expect(cmp).toHaveBeenCalled();
    // Not a key: refused as cmp refuses it.
    expect(() => order(NaN, 1)).toThrow();
    expect(() => order({}, "a")).toThrow();
  });

  it("leaves the snapshot as it is at open when no journal follows it", async () => {
    const dir = folder();
    const store = await openPersistentIndexedDb(dir);
    await tx(await db(store.factory), ["messages"], (s) => { s.messages.put({ linkId: "a", id: "1" }); });
    await store.close();
    const written = statSync(join(dir, "snapshot.bin")).mtimeMs;
    await new Promise((resolve) => setTimeout(resolve, 20));
    const again = await db(await open(dir));
    expect(statSync(join(dir, "snapshot.bin")).mtimeMs).toBe(written);
    expect(await read(again.transaction("messages").objectStore("messages").count())).toBe(1);
  });

  it("still restores a snapshot whose records are not in key order", async () => {
    const dir = folder();
    const { serialize } = await import("node:v8");
    writeFileSync(join(dir, "snapshot.bin"), serialize({ format: 1, databases: [{ name: "ghostly", version: 1, stores: [
      { name: "messages", keyPath: ["linkId", "id"], autoIncrement: false, keyGenerator: null, indexes: [{ name: "byLink", keyPath: "linkId", multiEntry: false, unique: false }],
        records: [[["b", "1"], { linkId: "b", id: "1" }], [["a", "2"], { linkId: "a", id: "2" }], [["a", "1"], { linkId: "a", id: "1" }]] },
      { name: "settings", keyPath: null, autoIncrement: false, keyGenerator: null, indexes: [], records: [] },
      { name: "log", keyPath: null, autoIncrement: true, keyGenerator: 1, indexes: [], records: [] },
    ] }] }));
    const d = await db(await open(dir));
    expect(await read(d.transaction("messages").objectStore("messages").getAllKeys())).toEqual([["a", "1"], ["a", "2"], ["b", "1"]]);
    expect(await read(d.transaction("messages").objectStore("messages").index("byLink").getAllKeys("a"))).toEqual([["a", "1"], ["a", "2"]]);
  });

  it("refuses a snapshot from a newer format instead of starting empty", async () => {
    const dir = folder();
    const { serialize } = await import("node:v8");
    writeFileSync(join(dir, "snapshot.bin"), serialize({ format: 4, databases: [] }));
    await expect(openPersistentIndexedDb(dir)).rejects.toThrow(/newer/);
    expect(readFileSync(join(dir, "snapshot.bin")).length).toBeGreaterThan(0);
  });

  /** A database with every shape of index the engine and the wallets use: compound, nested, unique, multi-entry. */
  async function indexed(factory: IDBFactory): Promise<IDBDatabase> {
    (await db(factory)).close();
    return new Promise<IDBDatabase>((resolve, reject) => {
      const request = factory.open("ghostly", 2);
      request.onupgradeneeded = () => {
        const messages = request.transaction!.objectStore("messages");
        messages.createIndex("byLinkTime", ["linkId", "timestamp"]);
        messages.createIndex("byCard", "card.kind");
        request.result.createObjectStore("proofs", { keyPath: "secret" }).createIndex("byAmount", "amount", { unique: true });
        const notes = request.result.createObjectStore("notes", { autoIncrement: true });
        notes.createIndex("byTag", "tags", { multiEntry: true });
        notes.createIndex("byOwner", "owner");
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  }

  it("keeps every index in step with its store through overwrites, deletes, refused puts and aborted transactions", async () => {
    const factory = await open(folder());
    const d = await indexed(factory);
    let seed = 69;
    const random = (below: number) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % below; };
    const schema: Record<string, { name: string; path: string | string[]; multiEntry?: boolean }[]> = {
      messages: [{ name: "byLink", path: "linkId" }, { name: "byLinkTime", path: ["linkId", "timestamp"] }, { name: "byCard", path: "card.kind" }],
      proofs: [{ name: "byAmount", path: "amount" }],
      notes: [{ name: "byTag", path: "tags", multiEntry: true }, { name: "byOwner", path: "owner" }],
    };
    const at = (value: unknown, path: string) => path.split(".").reduce<unknown>((object, step) => (object as Record<string, unknown> | undefined)?.[step], value);
    /** What an index must hold for a store's records: [index key, primary key] in the index's order. */
    const expected = (index: { path: string | string[]; multiEntry?: boolean }, keys: IDBValidKey[], values: unknown[]) => {
      const entries: [IDBValidKey, IDBValidKey][] = [];
      values.forEach((value, i) => {
        const key = Array.isArray(index.path) ? index.path.map((path) => at(value, path)) : at(value, index.path);
        if (key === undefined || (Array.isArray(key) && !index.multiEntry && key.includes(undefined))) return;
        for (const one of index.multiEntry && Array.isArray(key) ? [...new Set(key)] : [key]) entries.push([one as IDBValidKey, keys[i]]);
      });
      return entries.sort((a, b) => factory.cmp(a[0], b[0]) || factory.cmp(a[1], b[1]));
    };
    const held = async (store: IDBObjectStore, name: string) => {
      const entries: [IDBValidKey, IDBValidKey][] = [];
      await new Promise<void>((resolve, reject) => {
        const request = store.index(name).openKeyCursor();
        request.onsuccess = () => { const cursor = request.result; if (!cursor) return resolve(); entries.push([cursor.key, cursor.primaryKey]); cursor.continue(); };
        request.onerror = () => reject(request.error);
      });
      return entries;
    };
    const check = async () => {
      for (const [name, indexes] of Object.entries(schema)) {
        const store = d.transaction(name).objectStore(name);
        const [keys, values] = [await read(store.getAllKeys()), await read(store.getAll())];
        for (const index of indexes) expect(await held(d.transaction(name).objectStore(name), index.name), `${name}.${index.name}`).toEqual(expected(index, keys, values));
      }
    };
    const message = () => ({ linkId: `chat-${random(4)}`, id: `m${random(60)}`, ...(random(5) ? { timestamp: random(1000) } : {}), ...(random(3) ? {} : { card: { kind: ["task", "usage"][random(2)] } }) });
    const tags = () => Array.from({ length: random(4) }, () => `t${random(5)}`);

    let aborted = 0, refused = 0;
    for (let round = 0; round < 120; round++) {
      const abort = random(6) === 0;
      const t = d.transaction(["messages", "proofs", "notes"], "readwrite");
      const done = new Promise<boolean>((resolve) => { t.oncomplete = () => resolve(true); t.onabort = () => resolve(false); });
      for (let op = 0; op < 12; op++) {
        const kind = random(10);
        if (kind < 4) t.objectStore("messages").put(message());
        else if (kind === 4) t.objectStore("messages").delete([`chat-${random(4)}`, `m${random(60)}`]);
        else if (kind === 5 && random(4) === 0) { const chat = `chat-${random(4)}`; t.objectStore("messages").delete(IDBKeyRange.bound([chat, "m1"], [chat, "m3"])); }
        else if (kind === 6) {
          // Amounts collide: the unique index refuses some, and the request's handler keeps the transaction going.
          const request = t.objectStore("proofs").put({ secret: `s${random(30)}`, amount: random(40) });
          request.onerror = (event) => { refused++; event.preventDefault(); event.stopPropagation(); };
        } else if (kind === 7) t.objectStore("proofs").delete(`s${random(30)}`);
        else if (kind === 8) t.objectStore("notes").put({ owner: `o${random(3)}`, tags: tags() }, random(3) ? 1 + random(40) : undefined);
        else t.objectStore("notes").delete(random(4) ? 1 + random(40) : IDBKeyRange.bound(1 + random(20), 25 + random(20)));
      }
      if (abort) t.abort();
      if (!(await done)) aborted++;
      if (round % 10 === 9) await check();
    }
    await check();
    expect(aborted).toBeGreaterThan(5);
    expect(refused).toBeGreaterThan(5);
    expect(await read(d.transaction("messages").objectStore("messages").count())).toBeGreaterThan(10);
  });

  it("writes over a message in the time of a new one, however many messages the profile's other chats hold", async () => {
    const d = await indexed(await open(folder()));
    for (let from = 0; from < 20_000; from += 5000) {
      await tx(d, ["messages"], (s) => {
        for (let i = from; i < from + 5000; i++) s.messages.put({ linkId: `chat-${i % 10}`, id: `m${i}`, timestamp: i, text: "x".repeat(40) });
      });
    }
    // A sent message is written again for each step of its delivery; a walk of the indexes took about 70 ms each here.
    await tx(d, ["messages"], (s) => { s.messages.put({ linkId: "new", id: "only", timestamp: 1, status: "sending" }); });
    const started = performance.now();
    await tx(d, ["messages"], (s) => {
      for (let i = 0; i < 60; i++) s.messages.put({ linkId: "new", id: "only", timestamp: 1, status: `step-${i}` });
      for (let i = 0; i < 20; i++) s.messages.delete(["chat-3", `m${3 + 10 * i}`]);
    });
    const took = performance.now() - started;
    const messages = () => d.transaction("messages").objectStore("messages");
    expect(await read(messages().index("byLink").getAll("new"))).toEqual([{ linkId: "new", id: "only", timestamp: 1, status: "step-59" }]);
    expect(await read(messages().index("byLinkTime").count(IDBKeyRange.bound(["chat-3", -Infinity], ["chat-3", Infinity])))).toBe(1980);
    expect(await read(messages().count())).toBe(19_981);
    expect(took).toBeLessThan(1500);
  }, 60_000);
  /** A journal as a killed process leaves it: one entry per transaction, each a list of ops. */
  function journalOf(...entries: unknown[][]): Buffer {
    return Buffer.concat(entries.map((ops) => { const body = serialize(ops); const header = Buffer.alloc(4); header.writeUInt32BE(body.length); return Buffer.concat([header, body]); }));
  }

  it("brings the indexes in step with what a journal changed: overwrites, deletes, a range, a clear, a unique key that moved", async () => {
    const dir = folder();
    const store = await openPersistentIndexedDb(dir);
    const first = await indexed(store.factory);
    await tx(first, ["messages", "proofs", "notes"], (s) => {
      for (let i = 0; i < 40; i++) s.messages.put({ linkId: `chat-${i % 4}`, id: `m${i}`, timestamp: i, ...(i % 5 === 0 && { card: { kind: "task" } }) });
      for (let i = 1; i <= 4; i++) s.proofs.put({ secret: `s${i}`, amount: i });
      s.notes.put({ owner: "ana", tags: ["a", "b"] });
      s.notes.put({ owner: "bob", tags: ["b"] });
    });
    first.close();
    await store.compact();
    await store.close();

    const put = (storeName: string, key: unknown, value: unknown) => ({ db: "ghostly", store: storeName, kind: "put", key, value });
    const gone = (storeName: string, key: unknown) => ({ db: "ghostly", store: storeName, kind: "delete", key });
    writeFileSync(join(dir, "journal.bin"), journalOf(
      // A message written again with another time and a card, twice; one removed; one removed and written back.
      [put("messages", ["chat-1", "m1"], { linkId: "chat-1", id: "m1", timestamp: 500, card: { kind: "poll" } })],
      [put("messages", ["chat-1", "m1"], { linkId: "chat-1", id: "m1", timestamp: 600, card: { kind: "poll" } }), gone("messages", ["chat-0", "m0"])],
      [gone("messages", ["chat-2", "m2"]), put("messages", ["chat-2", "m2"], { linkId: "chat-2", id: "m2", timestamp: 2, text: "back" })],
      // A whole chat removed by range, then one new message in it; a key that was never there removed.
      [gone("messages", { __ghostlyRange: { lower: ["chat-3", ""], upper: ["chat-3", "\uffff"], lowerOpen: false, upperOpen: false } }), gone("messages", ["nobody", "x"])],
      [put("messages", ["chat-3", "new"], { linkId: "chat-3", id: "new", timestamp: 9 })],
      // A unique key that moves from one proof to another, and a store cleared and filled again.
      [gone("proofs", "s1"), put("proofs", "s9", { secret: "s9", amount: 1 }), put("proofs", "s2", { secret: "s2", amount: 20 })],
      [{ db: "ghostly", store: "notes", kind: "clear" }, put("notes", 7, { owner: "cid", tags: ["c", "a"] })],
    ));

    const second = await db(await open(dir), "ghostly", 2);
    const messages = () => second.transaction("messages").objectStore("messages");
    const all = await read(messages().getAll()) as { linkId: string; id: string; timestamp: number; card?: { kind: string } }[];
    expect(all).toHaveLength(40 - 1 - 10 + 1);
    // Every index says what a walk of the store says, and nothing else.
    for (const chat of ["chat-0", "chat-1", "chat-2", "chat-3", "nobody"]) {
      const held = all.filter((m) => m.linkId === chat);
      expect(await read(messages().index("byLink").getAll(chat))).toEqual(held);
      expect(await read(messages().index("byLinkTime").getAll(IDBKeyRange.bound([chat, -Infinity], [chat, Infinity])))).toEqual([...held].sort((a, b) => a.timestamp - b.timestamp));
    }
    expect(await read(messages().index("byLink").count())).toBe(all.length);
    expect(await read(messages().index("byLinkTime").count())).toBe(all.length);
    expect(await read(messages().index("byCard").getAllKeys("poll"))).toEqual([["chat-1", "m1"]]);
    expect(await read(messages().index("byCard").count())).toBe(all.filter((m) => m.card).length);
    const proofs = () => second.transaction("proofs").objectStore("proofs").index("byAmount");
    expect(await read(proofs().getAllKeys())).toEqual(["s9", "s3", "s4", "s2"]);
    expect(((await read(proofs().get(1))) as { secret: string }).secret).toBe("s9");
    const notes = () => second.transaction("notes").objectStore("notes");
    expect(await read(notes().index("byTag").getAllKeys())).toEqual([7, 7]);
    expect(await read(notes().index("byTag").count("b"))).toBe(0);
    expect(await read(notes().index("byOwner").getAllKeys())).toEqual([7]);
    // And the store takes writes as before: the unique key is free where it left, taken where it went.
    await tx(second, ["proofs"], (s) => { s.proofs.put({ secret: "s10", amount: 2 }); });
    await expect(tx(second, ["proofs"], (s) => { s.proofs.add({ secret: "s11", amount: 1 }); })).rejects.toBeDefined();
  });

  it("replays a journal the snapshot already holds (killed between the two): rows that are there, a unique key that moved", async () => {
    const dir = folder();
    const store = await openPersistentIndexedDb(dir);
    const first = await indexed(store.factory);
    await tx(first, ["proofs", "messages"], (s) => {
      s.proofs.put({ secret: "s9", amount: 1 });
      s.messages.put({ linkId: "a", id: "2", timestamp: 2 });
    });
    first.close();
    await store.compact();
    await store.close();
    // The snapshot is the state after these: s1 held the amount, then s9 took it; a message came and went.
    writeFileSync(join(dir, "journal.bin"), journalOf(
      [{ db: "ghostly", store: "proofs", kind: "put", key: "s1", value: { secret: "s1", amount: 1 } }, { db: "ghostly", store: "messages", kind: "put", key: ["a", "1"], value: { linkId: "a", id: "1", timestamp: 1 } }],
      [{ db: "ghostly", store: "proofs", kind: "delete", key: "s1" }, { db: "ghostly", store: "proofs", kind: "put", key: "s9", value: { secret: "s9", amount: 1 } }],
      [{ db: "ghostly", store: "messages", kind: "delete", key: ["a", "1"] }, { db: "ghostly", store: "messages", kind: "put", key: ["a", "2"], value: { linkId: "a", id: "2", timestamp: 2 } }],
    ));
    const second = await db(await open(dir), "ghostly", 2);
    expect(await read(second.transaction("proofs").objectStore("proofs").index("byAmount").getAllKeys())).toEqual(["s9"]);
    expect(await read(second.transaction("messages").objectStore("messages").index("byLinkTime").getAllKeys())).toEqual([["a", "2"]]);
    expect(await read(second.transaction("messages").objectStore("messages").index("byLink").count())).toBe(1);
  });

  it("replays a journal of one message at the cost of one message, however many the store holds", async () => {
    const dir = folder();
    const store = await openPersistentIndexedDb(dir);
    const first = await indexed(store.factory);
    for (let from = 0; from < 20_000; from += 5000) {
      await tx(first, ["messages"], (s) => {
        for (let i = from; i < from + 5000; i++) s.messages.put({ linkId: `chat-${i % 10}`, id: `m${i}`, timestamp: i, text: "x".repeat(40) });
      });
    }
    const rawStore = (first.transaction("messages").objectStore("messages") as unknown as { _rawObjectStore: { rawIndexes: Map<string, object> } })._rawObjectStore;
    first.close();
    await store.compact();
    await store.close();
    // The same start twice: a journal that touches a store with no index, then one that touches the messages. The
    // indexes of every message were built again for the second, once each. What is counted is the records an index is
    // handed, not the time the start takes: two times of one run differ by more than any margin on a busy machine.
    const indexRecord = vi.spyOn(Object.getPrototypeOf(rawStore.rawIndexes.get("byLink")) as { storeRecord(...args: unknown[]): unknown }, "storeRecord");
    const start = async (journal: Buffer) => {
      writeFileSync(join(dir, "journal.bin"), journal);
      indexRecord.mockClear();
      await (await openPersistentIndexedDb(dir)).close();
      return indexRecord.mock.calls.length;
    };
    let plain: number, touched: number;
    try {
      plain = await start(journalOf([{ db: "ghostly", store: "settings", kind: "put", key: "name", value: "Alice" }]));
      touched = await start(journalOf([{ db: "ghostly", store: "messages", kind: "put", key: ["chat-1", "m1"], value: { linkId: "chat-1", id: "m1", timestamp: 1, text: "edited" } }]));
    } finally { indexRecord.mockRestore(); }
    const d = await db(await open(dir), "ghostly", 2);
    expect(await read(d.transaction("messages").objectStore("messages").index("byLinkTime").count())).toBe(20_000);
    expect(((await read(d.transaction("messages").objectStore("messages").index("byLink").get("chat-1"))) as { text: string }).text).toBe("edited");
    // The message as it was leaves the two indexes that hold it and the message as it is comes into them: four records.
    expect(touched - plain).toBeLessThanOrEqual(4);
  }, 60_000);
  /** The profile's folder as a kill leaves it: what is on disk now, with the store still open. */
  const killed = (dir: string) => { const copy = folder(); cpSync(dir, copy, { recursive: true }); return copy; };
  /** The journal's entries, each a list of ops. */
  function entriesOf(dir: string): { db: string; store: string; kind: string }[][] {
    const journal = readFileSync(join(dir, "journal.bin")), entries = [];
    for (let at = 0; at < journal.length; at += 4 + journal.readUInt32BE(at)) entries.push(deserialize(journal.subarray(at + 4, at + 4 + journal.readUInt32BE(at))));
    return entries;
  }
  const count = (d: IDBDatabase, index = "byLink") => read(d.transaction("messages").objectStore("messages").index(index).count());

  it("leaves a short journal at close and at the next start: the snapshot is not written again for a few rows", async () => {
    const dir = folder();
    const first = await openPersistentIndexedDb(dir);
    const d = await db(first.factory);
    await first.flush();
    const snapshot = () => statSync(join(dir, "snapshot.bin")).mtimeMs;
    const written = snapshot();
    await new Promise((resolve) => setTimeout(resolve, 20));
    await tx(d, ["messages"], (s) => { s.messages.put({ linkId: "a", id: "1" }); });
    // A relaxed entry waits for a sync: the close brings it, one sync for the entry and the mark.
    const relaxed = d.transaction("settings", "readwrite", { durability: "relaxed" });
    relaxed.objectStore("settings").put("seen", "m1");
    await new Promise<void>((resolve) => { relaxed.oncomplete = () => resolve(); });
    const before = syncs.count;
    await first.close();
    expect(syncs.count - before).toBe(1);
    expect(snapshot()).toBe(written);
    expect(first.journalBytes()).toBeGreaterThan(0);
    expect(statSync(join(dir, "journal.bin")).mode & 0o777).toBe(0o600);
    // The mark names a database no profile has: a version that knows nothing of it finds no store for it, and skips it.
    expect(entriesOf(dir).at(-1)).toEqual([{ db: "__ghostly_closed__", store: "", kind: "clear" }]);

    const second = await openPersistentIndexedDb(dir);
    expect(second.recovered).toBe(false);
    expect(snapshot()).toBe(written);
    const again = await db(second.factory);
    expect(await count(again)).toBe(1);
    expect(await read(again.transaction("settings").objectStore("settings").get("m1"))).toBe("seen");
    await tx(again, ["messages"], (s) => { s.messages.put({ linkId: "a", id: "2" }); s.messages.delete(["a", "1"]); });
    await second.close();
    expect(snapshot()).toBe(written);

    const third = await openPersistentIndexedDb(dir);
    opened.push(third);
    expect(third.recovered).toBe(false);
    expect(await read((await db(third.factory)).transaction("messages").objectStore("messages").index("byLink").getAllKeys())).toEqual([["a", "2"]]);
  });

  it("writes nothing at close when nothing was written since the journal's mark", async () => {
    const dir = folder();
    const first = await openPersistentIndexedDb(dir);
    await tx(await db(first.factory), ["messages"], (s) => { s.messages.put({ linkId: "a", id: "1" }); });
    await first.close();
    const journal = readFileSync(join(dir, "journal.bin"));

    const second = await openPersistentIndexedDb(dir);
    expect(await count(await db(second.factory))).toBe(1);
    const before = syncs.count;
    await second.close();
    expect(syncs.count - before).toBe(0);
    expect(readFileSync(join(dir, "journal.bin")).equals(journal)).toBe(true);
    // Nor with no journal at all: a store that was folded and only read.
    const third = await openPersistentIndexedDb(dir);
    await third.compact();
    await third.close();
    const fourth = await openPersistentIndexedDb(dir);
    expect(fourth.recovered).toBe(false);
    const folded = syncs.count;
    await fourth.close();
    expect(syncs.count - folded).toBe(0);
    expect(fourth.journalBytes()).toBe(0);
  });

  it("says a store was not closed when its journal has no mark at its end, until the next close", async () => {
    const dir = folder();
    const first = await openPersistentIndexedDb(dir);
    opened.push(first);
    const d = await db(first.factory);
    await tx(d, ["messages"], (s) => { s.messages.put({ linkId: "a", id: "1" }); });
    // Killed after its first write, with the journal never closed.
    const afterOne = killed(dir);
    await first.close();
    const reopened = await openPersistentIndexedDb(dir);
    opened.push(reopened);
    await tx(await db(reopened.factory), ["messages"], (s) => { s.messages.put({ linkId: "a", id: "2" }); });
    // Killed after a write that came behind an older close mark: the mark is not the journal's end any more.
    const afterMark = killed(dir);

    for (const [copy, rows] of [[afterOne, 1], [afterMark, 2]] as const) {
      const written = statSync(join(copy, "snapshot.bin")).mtimeMs;
      const second = await openPersistentIndexedDb(copy);
      expect(second.recovered).toBe(true);
      expect(await count(await db(second.factory))).toBe(rows);
      // Whole and short: the journal stays, and this close marks it.
      expect(statSync(join(copy, "snapshot.bin")).mtimeMs).toBe(written);
      expect(second.journalBytes()).toBeGreaterThan(0);
      await second.close();
      const third = await openPersistentIndexedDb(copy);
      expect(third.recovered).toBe(false);
      expect(await count(await db(third.factory))).toBe(rows);
      await third.close();
    }
  });

  it("folds a journal cut short before anything is appended to it: what is written after a torn entry is read back", async () => {
    const dir = folder();
    const first = await openPersistentIndexedDb(dir);
    await tx(await db(first.factory), ["messages"], (s) => { s.messages.put({ linkId: "a", id: "1" }); });
    await first.close();
    // Killed while it wrote an entry, and killed while it wrote the close mark itself.
    const tornEntry = killed(dir), tornMark = killed(dir);
    const header = Buffer.alloc(4); header.writeUInt32BE(1000);
    appendFileSync(join(tornEntry, "journal.bin"), Buffer.concat([header, Buffer.from("partial")]));
    truncateSync(join(tornMark, "journal.bin"), statSync(join(tornMark, "journal.bin")).size - 3);

    for (const copy of [tornEntry, tornMark]) {
      const second = await openPersistentIndexedDb(copy);
      opened.push(second);
      expect(second.recovered).toBe(true);
      expect(second.journalBytes()).toBe(0);
      await tx(await db(second.factory), ["messages"], (s) => { s.messages.put({ linkId: "a", id: "2" }); });
      // Killed again: the new entry is the first thing in its journal, not something behind torn bytes.
      const third = await openPersistentIndexedDb(killed(copy));
      expect(third.recovered).toBe(true);
      expect(await count(await db(third.factory))).toBe(2);
      await third.close();
    }
  });

  it("folds a journal past a megabyte, at close and at a start that finds one", async () => {
    const dir = folder();
    const first = await openPersistentIndexedDb(dir);
    opened.push(first);
    const d = await db(first.factory);
    for (let i = 0; i < 6; i++) await tx(d, ["messages"], (s) => { s.messages.put({ linkId: "a", id: `m${i}`, text: "x".repeat(200_000) }); });
    expect(first.journalBytes()).toBeGreaterThan(1024 * 1024);
    const long = killed(dir);
    await first.close();
    expect(first.journalBytes()).toBe(0);

    const second = await openPersistentIndexedDb(long);
    expect(second.recovered).toBe(true);
    expect(second.journalBytes()).toBe(0);
    expect(await count(await db(second.factory))).toBe(6);
    await second.close();
    for (const folderOf of [dir, long]) {
      const third = await openPersistentIndexedDb(folderOf);
      expect(third.recovered).toBe(false);
      expect(await count(await db(third.factory))).toBe(6);
      await third.close();
    }
  });
  it("does not replay a journal over a snapshot that holds it already: one that names another snapshot is left out", async () => {
    const dir = folder();
    const first = await openPersistentIndexedDb(dir);
    await tx(await db(first.factory), ["settings"], (s) => { s.settings.put("v1", "kept"); s.settings.put("v1", "spent"); });
    await first.close();
    const journal = readFileSync(join(dir, "journal.bin"));
    // The next process rewrites one row and removes the other (as an upgrade does), and folds.
    const second = await openPersistentIndexedDb(dir);
    await tx(await db(second.factory), ["settings"], (s) => { s.settings.put("v2", "kept"); s.settings.delete("spent"); });
    await second.compact();
    await second.close();
    // Killed between the snapshot's rename and the journal's unlink: the new snapshot, with the journal it folded.
    writeFileSync(join(dir, "journal.bin"), journal);

    const third = await openPersistentIndexedDb(dir);
    expect(third.recovered).toBe(true);
    expect(third.journalBytes()).toBe(0);
    const settings = (await db(third.factory)).transaction("settings").objectStore("settings");
    expect(await read(settings.get("kept"))).toBe("v2");
    expect(await read(settings.get("spent"))).toBeUndefined();
    await third.close();
    const fourth = await openPersistentIndexedDb(dir);
    expect(fourth.recovered).toBe(false);
    await fourth.close();
  });

  it("folds a journal that names no snapshot (an older version's), and keeps the next one", async () => {
    const dir = folder();
    const first = await openPersistentIndexedDb(dir);
    (await db(first.factory)).close();
    await first.close();
    writeFileSync(join(dir, "journal.bin"), journalOf([{ db: "ghostly", store: "settings", kind: "put", key: "name", value: "Alice" }]));
    const second = await openPersistentIndexedDb(dir);
    expect(second.recovered).toBe(true);
    expect(second.journalBytes()).toBe(0);
    const d = await db(second.factory);
    expect(await read(d.transaction("settings").objectStore("settings").get("name"))).toBe("Alice");
    await tx(d, ["settings"], (s) => { s.settings.put("Bob", "name"); });
    await second.close();
    expect(entriesOf(dir)[0]).toMatchObject([{ db: "__ghostly_journal__", kind: "clear" }]);
    const written = statSync(join(dir, "snapshot.bin")).mtimeMs;
    await new Promise((resolve) => setTimeout(resolve, 20));
    const third = await openPersistentIndexedDb(dir);
    expect(statSync(join(dir, "snapshot.bin")).mtimeMs).toBe(written);
    expect(await read((await db(third.factory)).transaction("settings").objectStore("settings").get("name"))).toBe("Bob");
    await third.close();
  });

  it("writes the whole store at close after a write that failed: what is held reaches the disk", async () => {
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      const dir = folder();
      const first = await openPersistentIndexedDb(dir);
      // The snapshot of a new database's stores cannot be written (a full disk): rows for stores no snapshot has.
      faults.rename = true;
      const d = await db(first.factory);
      await first.flush();
      faults.rename = false;
      expect(stderr.mock.calls.join("")).toContain("storage write failed");
      await tx(d, ["messages"], (s) => { s.messages.put({ linkId: "a", id: "1" }); s.messages.put({ linkId: "a", id: "2" }); });
      await first.close();
      expect(first.journalBytes()).toBe(0);
      const second = await openPersistentIndexedDb(dir);
      expect(await count(await db(second.factory))).toBe(2);
      // And a fold someone asked for says that it failed: a backup does not copy an older snapshot as if it were whole.
      faults.rename = true;
      await expect(second.compact()).rejects.toThrow("ENOSPC");
      faults.rename = false;
      await second.close();
    } finally { faults.rename = false; stderr.mockRestore(); }
  });

  it("writes a journal entry whole when the disk takes it in parts: the entries behind it are read back", async () => {
    const dir = folder();
    const first = await openPersistentIndexedDb(dir);
    opened.push(first);
    const d = await db(first.factory);
    await first.flush();
    await tx(d, ["messages"], (s) => { s.messages.put({ linkId: "a", id: "1" }); });
    faults.short = true;
    await tx(d, ["messages"], (s) => { s.messages.put({ linkId: "a", id: "2" }); });
    expect(faults.short).toBe(false);
    await tx(d, ["messages"], (s) => { s.messages.put({ linkId: "a", id: "3" }); });
    const second = await openPersistentIndexedDb(killed(dir));
    expect(await count(await db(second.factory))).toBe(3);
    await second.close();
  });

  it("refuses a transaction the full disk could not take, holds nothing of it, and closes whole once there is room", async () => {
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      const dir = folder();
      const first = await openPersistentIndexedDb(dir);
      const d = await db(first.factory);
      await first.flush();
      await tx(d, ["settings", "messages"], (s) => { s.settings.put("Before", "nick"); s.messages.put({ linkId: "a", id: "1" }); });
      faults.full = true;
      // The engine hears that it failed, as an error that names the disk, not that it was done.
      const refused = await tx(d, ["settings", "messages"], (s) => { s.settings.put("Full", "nick"); s.messages.put({ linkId: "a", id: "2" }); }).catch((error: unknown) => error);
      expect(refused).toMatchObject({ name: "QuotaExceededError", message: `No room left on the disk of ${dir}: free some space, then try again`, cause: { code: "ENOSPC" } });
      faults.full = false;
      // Nothing of it is held: a read does not show it as set.
      expect(await read(d.transaction("settings").objectStore("settings").get("nick"))).toBe("Before");
      expect(await count(d)).toBe(1);
      // Room again: the next write is on disk, and found after a crash (nothing torn sits before it in the journal).
      await tx(d, ["settings", "messages"], (s) => { s.settings.put("After", "nick"); s.messages.put({ linkId: "a", id: "3" }); });
      const crashed = await openPersistentIndexedDb(killed(dir));
      const c = await db(crashed.factory);
      expect(await read(c.transaction("settings").objectStore("settings").get("nick"))).toBe("After");
      expect(await count(c)).toBe(2);
      await crashed.close();
      await first.close();
      const second = await openPersistentIndexedDb(dir);
      const e = await db(second.factory);
      expect(await read(e.transaction("settings").objectStore("settings").get("nick"))).toBe("After");
      expect(await count(e)).toBe(2);
      await second.close();
    } finally { faults.full = false; stderr.mockRestore(); }
  });
});

/**
 * The engine's messages and their indexes are kept in rows.db (SQLite), not in memory: the store's tree and its
 * indexes' are SQL trees, and the snapshot (format 3) says only that they are there. A daemon held every message of
 * its history in memory, about 1.3 KB each.
 */
describe("messages kept in rows.db", () => {
  const copyOf = (dir: string) => { const copy = folder(); cpSync(dir, copy, { recursive: true }); return copy; };
  /** The messages store's entries in rows.db (`idx` "" is the store's own tree, else an index's). */
  const entryCount = async (dir: string, idx = "") => {
    const { DatabaseSync } = await import("node:sqlite");
    const file = new DatabaseSync(join(dir, "rows.db"));
    try { return Number((file.prepare("SELECT count(*) AS n FROM entries e JOIN trees t ON e.tree = t.id WHERE t.store = 'messages' AND t.idx = ?").get(idx) as { n: number }).n); } finally { file.close(); }
  };
  /** Until the layers of the transactions finished so far are in rows.db: they go there 250 ms after (`APPLY_MS`). */
  const applied = () => new Promise((resolve) => setTimeout(resolve, 300));
  const snapshotOf = (dir: string) => deserialize(readFileSync(join(dir, "snapshot.bin"))) as { format: number; databases: { name: string; stores: { name: string; records: unknown[]; onDisk?: boolean }[] }[] };
  const messagesIn = (dir: string) => snapshotOf(dir).databases.find((d) => d.name === "ghostly")!.stores.find((s) => s.name === "messages")!;
  const rawMessages = (factory: IDBFactory) => (factory as unknown as { _databases: Map<string, { rawObjectStores: Map<string, { records: { records: object } }> }> })._databases.get("ghostly")!.rawObjectStores.get("messages")!.records;
  const message = (i: number) => ({ linkId: `chat-${i % 3}`, id: `m${String(i).padStart(3, "0")}`, timestamp: 1000 + i, text: `message ${i} `.repeat(20), ...(i % 4 ? {} : { card: { kind: "task" } }) });
  /** Every message, read on a connection of its own, closed after (an open one would hold back an upgrade). */
  const all = async (factory: IDBFactory) => { const d = await db(factory); try { return await read(d.transaction("messages").objectStore("messages").getAll()); } finally { d.close(); } };
  const upgrade = (factory: IDBFactory, version: number, work: (t: IDBTransaction) => void) => new Promise<IDBDatabase>((resolve, reject) => {
    const request = factory.open("ghostly", version);
    request.onupgradeneeded = () => work(request.transaction!);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });

  it("keeps the messages and their index entries in rows.db; the snapshot says only that they are there; a restart reads the same", async () => {
    const dir = folder();
    const store = await openPersistentIndexedDb(dir);
    for (let i = 0; i < 20; i++) await tx(await db(store.factory), ["messages", "settings"], (s) => { s.messages.put(message(i)); s.settings.put({ v: i }, "k"); });
    expect(rawMessages(store.factory).records.constructor.name).toBe("SqlTree");
    const before = await all(store.factory);
    expect(before).toHaveLength(20);
    await applied();
    expect(await entryCount(dir)).toBe(20);
    expect(await entryCount(dir, "byLink")).toBe(20);
    await store.compact();
    expect(snapshotOf(dir).format).toBe(3);
    expect(messagesIn(dir)).toMatchObject({ records: [], onDisk: true });
    // Other stores keep their values inline.
    expect(snapshotOf(dir).databases[0]!.stores.find((s) => s.name === "settings")!.records).toEqual([["k", { v: 19 }]]);
    await store.close();

    const again = await openPersistentIndexedDb(dir);
    opened.push(again);
    expect(await all(again.factory)).toEqual(before);
    expect(await read((await db(again.factory)).transaction("messages").objectStore("messages").index("byLink").getAll("chat-1"))).toEqual(before.filter((m) => (m as { linkId: string }).linkId === "chat-1"));
  });

  it("keeps each file's state (its transfer and wire3 record) in rows.db too; the files store, which may hold a Blob, stays in memory", async () => {
    const dir = folder();
    const store = await openPersistentIndexedDb(dir);
    const files = await upgrade(store.factory, 1, (t) => {
      t.db.createObjectStore("files", { keyPath: "id" }).createIndex("byLink", "linkId");
      t.db.createObjectStore("fileState", { keyPath: "id" });
    });
    const state = (i: number) => ({ id: `f${i}`, transfer: { state: "done", transferred: 8192, size: 8192 }, wire3: { id: `w${i}`, offset: 8192, digest: "d".repeat(64) } });
    for (let i = 0; i < 10; i++) await tx(files, ["files", "fileState"], (s) => { s.files.put({ id: `f${i}`, linkId: "chat-0", createdAt: i }); s.fileState.put(state(i)); });
    await tx(files, ["files"], (s) => { s.files.put({ id: "held", linkId: "chat-0", blob: new Blob(["bytes"]) }); });
    files.close();
    await store.compact();
    const stores = snapshotOf(dir).databases.find((d) => d.name === "ghostly")!.stores;
    expect(stores.find((s) => s.name === "fileState")).toMatchObject({ records: [], onDisk: true });
    expect(stores.find((s) => s.name === "files")!.records).toHaveLength(11);
    await store.close();

    const again = await openPersistentIndexedDb(dir);
    opened.push(again);
    const reopened = await upgrade(again.factory, 1, () => {});
    expect(await read(reopened.transaction("fileState").objectStore("fileState").get("f3"))).toEqual(state(3));
    expect(await (await read(reopened.transaction("files").objectStore("files").get("held")) as { blob: Blob }).blob.text()).toBe("bytes");
    reopened.close();
  });

  it("moves the file states of a profile that kept them in memory (messages already in rows.db) at its first open", async () => {
    const dir = folder();
    const old = await openPersistentIndexedDb(dir, { rowsOnDisk: (_db, name) => name === "messages" });
    const d = await upgrade(old.factory, 1, (t) => { t.db.createObjectStore("fileState", { keyPath: "id" }); });
    for (let i = 0; i < 5; i++) await tx(d, ["fileState"], (s) => { s.fileState.put({ id: `f${i}`, transfer: { state: "done" } }); });
    d.close();
    await old.compact();
    await old.close();
    const inline = () => snapshotOf(dir).databases.find((x) => x.name === "ghostly")!.stores.find((s) => s.name === "fileState")!;
    expect(inline().records).toHaveLength(5);

    const store = await openPersistentIndexedDb(dir);
    opened.push(store);
    expect(inline()).toMatchObject({ records: [], onDisk: true });
    const reopened = await upgrade(store.factory, 1, () => {});
    expect(await read(reopened.transaction("fileState").objectStore("fileState").getAll())).toHaveLength(5);
    reopened.close();
  });

  it("hands out the values it reads from rows.db as v8 made them, with no second copy; changing one changes nothing stored", async () => {
    const dir = folder();
    const store = await openPersistentIndexedDb(dir);
    opened.push(store);
    const d = await db(store.factory);
    for (let i = 0; i < 30; i++) await tx(d, ["messages"], (s) => { s.messages.put(message(i)); });
    await applied();
    const expected = await all(store.factory);
    const clone = vi.spyOn(globalThis, "structuredClone");
    const objects = d.transaction("messages").objectStore("messages");
    const [whole, chat, one] = await Promise.all([read(objects.getAll()), read(objects.index("byLink").getAll("chat-1")), read(objects.get(["chat-2", "m005"]))]);
    const copies = clone.mock.calls.length;
    clone.mockRestore();
    expect(whole).toEqual(expected);
    expect(chat).toHaveLength(10);
    expect(one).toMatchObject({ id: "m005" });
    expect(copies).toBe(0);
    for (const value of [...whole, ...chat, one] as { text: string }[]) value.text = "changed";
    expect(await all(store.factory)).toEqual(expected);
    // A value still in a transaction's layer (SQLite has not taken it) is the store's own: it is copied.
    const apply = vi.spyOn(TreeFile.prototype, "apply").mockImplementationOnce(() => { throw new Error("SQLITE_IOERR: disk I/O error"); });
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try { await tx(d, ["messages"], (s) => { s.messages.put({ ...message(31), text: "late" }); }); await applied(); } finally { apply.mockRestore(); stderr.mockRestore(); }
    const late =await read(d.transaction("messages").objectStore("messages").get(["chat-1", "m031"])) as { text: string };
    late.text = "changed";
    for (const value of await all(store.factory) as { text: string }[]) value.text = "changed";
    expect(await read(d.transaction("messages").objectStore("messages").get(["chat-1", "m031"]))).toMatchObject({ text: "late" });
    expect(await all(store.factory)).toEqual([...expected, { ...message(31), text: "late" }].sort((a, b) => (a.linkId + a.id < b.linkId + b.id ? -1 : 1)));
  });

  it("takes the transactions that finish close together into SQLite at once, not each in a SQLite transaction of its own", async () => {
    // Each SQLite transaction rewrites every page it touches: one per journal entry (a message's send, each delivery
    // step, its read) wrote ~80 KB of rows.db's WAL per message, and checkpointed it on the daemon's thread every ~50.
    const dir = folder();
    const store = await openPersistentIndexedDb(dir);
    opened.push(store);
    const d = await db(store.factory);
    // The schema's fold done first: it takes the trees' layers to SQLite too. Its 250 ms apply timer fired, and the fold
    // itself ended, however slow the disk is with its snapshot.
    await applied();
    await store.flush();
    const apply = vi.spyOn(TreeFile.prototype, "apply");
    // The batch's 250 ms held while the 20 finish, by the batch and not by the clock: a slow runner (Linux ARM64, under
    // the whole suite) took longer than that over them, and split them in two.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      for (let i = 0; i < 20; i++) await tx(d, ["messages"], (s) => { s.messages.put(message(i)); });
      // Read before SQLite has them: from the layers.
      expect(await all(store.factory)).toHaveLength(20);
      expect(apply).not.toHaveBeenCalled();
      expect(await entryCount(dir)).toBe(0);
      // Killed now: the journal has them all, and the next start puts them in rows.db.
      const crashed = copyOf(dir);
      // Not before the batch's 250 ms: a shorter one is a SQLite transaction per entry again.
      vi.advanceTimersByTime(249);
      expect(apply).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      // The 20 in one SQLite transaction.
      expect(apply).toHaveBeenCalledOnce();
      expect(await entryCount(dir)).toBe(20);
      expect(await entryCount(dir, "byLink")).toBe(20);
      vi.useRealTimers();
      // Opened after: its probe's schema change folds the first store's journal too (the classes are shared).
      const second = await openPersistentIndexedDb(crashed);
      opened.push(second);
      expect(await all(second.factory)).toHaveLength(20);
      expect(await entryCount(crashed)).toBe(20);
    } finally { vi.useRealTimers(); apply.mockRestore(); }
  });

  it("after a crash, replays what SQLite did not take, and skips what it did", async () => {
    const dir = folder();
    const store = await openPersistentIndexedDb(dir);
    opened.push(store);
    const d = await db(store.factory);
    for (let i = 0; i < 10; i++) await tx(d, ["messages"], (s) => { s.messages.put(message(i)); });
    await store.compact();
    for (let i = 0; i < 5; i++) await tx(d, ["messages"], (s) => { s.messages.put({ ...message(i), text: "edited" }); });
    await tx(d, ["messages"], (s) => { s.messages.delete(["chat-0", "m006"]); s.messages.delete(IDBKeyRange.bound(["chat-1", "m007"], ["chat-1", "m007"])); });
    await applied();
    // SQLite fails to take the last one: the journal has it, the layer stays in memory, reads find it.
    const apply = vi.spyOn(TreeFile.prototype, "apply").mockImplementationOnce(() => { throw new Error("SQLITE_IOERR: disk I/O error"); });
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try { await tx(d, ["messages"], (s) => { s.messages.put({ ...message(9), text: "late" }); }); await applied(); } finally { apply.mockRestore(); stderr.mockRestore(); }
    const expected = await all(store.factory);
    expect(expected).toHaveLength(8);
    expect(expected.find((m) => (m as { id: string }).id === "m009")).toMatchObject({ text: "late" });
    const crashed = copyOf(dir);
    expect(await entryCount(crashed)).toBe(8);

    const second = await openPersistentIndexedDb(crashed);
    opened.push(second);
    expect(second.recovered).toBe(true);
    expect(await all(second.factory)).toEqual(expected);
    // The index too: chat-1's messages by the index, as the store has them.
    expect((await read((await db(second.factory)).transaction("messages").objectStore("messages").index("byLink").getAll("chat-1"))).map((m) => (m as { id: string }).id)).toEqual(["m001", "m004"]);
    await second.compact();
    expect(await entryCount(crashed)).toBe(8);
    expect(await entryCount(crashed, "byLink")).toBe(8);
  });

  it("a cleared store, a deleted index and an aborted transaction leave nothing behind in rows.db", async () => {
    const dir = folder();
    const store = await openPersistentIndexedDb(dir);
    opened.push(store);
    let d = await db(store.factory);
    for (let i = 0; i < 6; i++) await tx(d, ["messages"], (s) => { s.messages.put(message(i)); });
    await tx(d, ["messages"], (s) => { s.messages.clear(); });
    await tx(d, ["messages"], (s) => { s.messages.put(message(99)); });
    // Aborted: none of its writes reaches rows.db, and reads never see them.
    const t = d.transaction("messages", "readwrite");
    t.objectStore("messages").put(message(50));
    t.objectStore("messages").delete(["chat-0", "m099"]);
    t.abort();
    await new Promise((resolve) => { t.onabort = resolve; });
    expect((await all(store.factory)).map((m) => (m as { id: string }).id)).toEqual(["m099"]);
    await applied();
    expect(await entryCount(dir)).toBe(1);
    d.close();
    d = await upgrade(store.factory, 2, (u) => { u.objectStore("messages").deleteIndex("byLink"); });
    d.close();
    await store.compact();
    expect(await entryCount(dir, "byLink")).toBe(0);
    expect(await entryCount(dir)).toBe(1);
  });

  it("a chat's deleted messages leave no copy of their text in the profile's files after the fold", async () => {
    const dir = folder();
    const store = await openPersistentIndexedDb(dir);
    const d = await db(store.factory);
    const secret = (i: number) => ({ ...message(i), text: `deleted-secret-${i} `.repeat(20) });
    for (let i = 0; i < 12; i++) await tx(d, ["messages"], (s) => { s.messages.put(i % 3 === 1 ? secret(i) : message(i)); });
    await store.compact();
    // `chat remove`: the chat's key range; `message delete`: one key (here chat-1's, as db.deleteLink deletes them).
    await tx(d, ["messages"], (s) => { s.messages.delete(IDBKeyRange.bound(["chat-1"], ["chat-1", []])); });
    d.close();
    await store.compact();
    await store.close();
    expect(await entryCount(dir)).toBe(8);
    for (const name of readdirSync(dir)) expect(readFileSync(join(dir, name)).includes("deleted-secret"), name).toBe(false);
  });

  it("with SqliteMessageStore attached, edited and deleted messages leave zero FTS trigrams in db/ after the fold and once an hour old", async () => {
    const sqlite = (await loadSqlite())!;
    // Each trigram starts with a distinct 3-byte or 4-byte NFKD-invariant UTF-8 lead byte (0xE0..0xEA, 0xED, 0xEF, 0xF0),
    // so FTS5 never prefix-compresses them and every 3-codepoint trigram is 9-10 UTF-8 bytes (72-80 bits), avoiding 3-byte
    // ASCII false positives against SQLite page headers, WAL checksums, and B-tree pointers.
    const EDIT_SECRET = "\u0915\u10d0\u2200\u3042\u4e00\u9900\u9a00";
    const DEL_SECRET = "\u5200\u6000\u7000\u8000\u9000\u9b00\u9c00";
    const LINK_SECRET = "\ua000\ud7b0\ufa0e\u{1f680}\u9d00\u9e00";
    const HOURLY_SECRET = "\u0915\u10d0\u2200\u3042\u4e00\u5200\u6000\u7000\u8000\u9000\ua000\ud7b0\ufa0e\u{1f680}\u9f00\u9f10";

    const trigramsOf = (secret: string): string[] => {
      const chars = [...secret];
      return Array.from({ length: chars.length - 2 }, (_, i) => chars.slice(i, i + 3).join(""));
    };
    const ftsTermsInDb = (targetDir: string, secret: string): string[] => {
      const ro = new sqlite.DatabaseSync(join(targetDir, "messages.sqlite"), { readOnly: true });
      try {
        ro.exec("CREATE VIRTUAL TABLE temp.fts_terms USING fts5vocab(main, 'messages_fts', 'row')");
        const terms = new Set((ro.prepare("SELECT term FROM temp.fts_terms").all() as { term: string }[]).map((r) => r.term));
        return trigramsOf(secret).filter((tri) => terms.has(tri));
      } finally {
        ro.close();
      }
    };
    const trigramsInDir = (targetDir: string, secret: string): string[] => {
      const files = readdirSync(targetDir).map((name) => readFileSync(join(targetDir, name)));
      return trigramsOf(secret).filter((tri) => {
        const u8 = Buffer.from(tri, "utf8");
        return files.some((bytes) => bytes.includes(u8));
      });
    };
    const hasSecretInDir = (targetDir: string, secret: string): boolean => {
      const u8 = Buffer.from(secret, "utf8");
      const u16 = Buffer.from(secret, "utf16le");
      return readdirSync(targetDir).some((name) => {
        const bytes = readFileSync(join(targetDir, name));
        return bytes.includes(u8) || bytes.includes(u16);
      });
    };

    // 1. Explicit fold (`compact`) after edit + single delete + whole-chat delete across 600 filler rows.
    const dir = folder();
    const ms = await openSqliteMessageStore(join(dir, "messages.sqlite"));
    const store = await openPersistentIndexedDb(dir, { messageStore: ms });
    ms.putMessages(
      Array.from({ length: 300 }, (_, i) => ({ linkId: "chat-0", id: `f_${i}`, text: `ordinary line ${i}`, sender: "peer" as const, timestamp: i + 1, via: "datalink" as const })),
    );
    ms.putMessage({ linkId: "chat-0", id: "m_edit", text: EDIT_SECRET, sender: "me", delivery: "sent", timestamp: 400, via: "datalink" });
    ms.putMessage({ linkId: "chat-0", id: "m_del", text: DEL_SECRET, sender: "peer", timestamp: 401, via: "datalink" });
    ms.putMessage({ linkId: "chat-gone", id: "m_link", text: LINK_SECRET, sender: "peer", timestamp: 402, via: "datalink" });
    ms.sync();

    expect(ftsTermsInDb(dir, EDIT_SECRET)).toHaveLength(5);
    expect(ftsTermsInDb(dir, DEL_SECRET)).toHaveLength(5);
    expect(ftsTermsInDb(dir, LINK_SECRET)).toHaveLength(4);
    expect(trigramsInDir(dir, EDIT_SECRET)).toHaveLength(5);
    expect(trigramsInDir(dir, DEL_SECRET)).toHaveLength(5);
    expect(trigramsInDir(dir, LINK_SECRET)).toHaveLength(4);
    expect(hasSecretInDir(dir, EDIT_SECRET)).toBe(true);
    expect(hasSecretInDir(dir, DEL_SECRET)).toBe(true);
    expect(hasSecretInDir(dir, LINK_SECRET)).toBe(true);
    expect(ms.deletedTextSince()).toBeUndefined();

    // Delivery update alone does not mark deleted FTS text.
    ms.updateDelivery("chat-0", "m_edit", "delivered");
    expect(ms.deletedTextSince()).toBeUndefined();

    ms.patchMessage("chat-0", "m_edit", () => ({ text: "ordinary replacement" }));
    ms.deleteMessage("chat-0", "m_del");
    ms.deleteMessagesForLink("chat-gone");
    ms.putMessages(
      Array.from({ length: 300 }, (_, i) => ({ linkId: "chat-0", id: `f_${300 + i}`, text: `ordinary line ${300 + i}`, sender: "peer" as const, timestamp: 800 + i, via: "datalink" as const })),
    );
    ms.sync();

    expect(ms.deletedTextSince()).toBeTypeOf("number");
    // Before the fold, contentless_delete FTS5 segments still hold all trigrams of the edited and deleted secrets.
    expect(trigramsInDir(dir, EDIT_SECRET)).toHaveLength(5);
    expect(trigramsInDir(dir, DEL_SECRET)).toHaveLength(5);
    expect(trigramsInDir(dir, LINK_SECRET)).toHaveLength(4);

    await store.compact();
    expect(ms.deletedTextSince()).toBeUndefined();
    expect(ftsTermsInDb(dir, EDIT_SECRET)).toEqual([]);
    expect(ftsTermsInDb(dir, DEL_SECRET)).toEqual([]);
    expect(ftsTermsInDb(dir, LINK_SECRET)).toEqual([]);
    expect(trigramsInDir(dir, EDIT_SECRET)).toEqual([]);
    expect(trigramsInDir(dir, DEL_SECRET)).toEqual([]);
    expect(trigramsInDir(dir, LINK_SECRET)).toEqual([]);
    expect(hasSecretInDir(dir, EDIT_SECRET)).toBe(false);
    expect(hasSecretInDir(dir, DEL_SECRET)).toBe(false);
    expect(hasSecretInDir(dir, LINK_SECRET)).toBe(false);
    await store.close();

    // 2. Automatic 1-hour fold (`DELETE_FOLD_MS`) across restart, write, and close, persisted in SQLite `meta`.
    const realNow = Date.now();
    const makeDirty = async () => {
      const sub = folder();
      const subMs = await openSqliteMessageStore(join(sub, "messages.sqlite"));
      const subStore = await openPersistentIndexedDb(sub, { messageStore: subMs });
      const subDb = await db(subStore.factory);
      await subStore.compact();
      subMs.putMessages(
        Array.from({ length: 300 }, (_, i) => ({ linkId: "chat-h", id: `h_${i}`, text: `ordinary line ${i}`, sender: "peer" as const, timestamp: i + 1, via: "datalink" as const })),
      );
      subMs.putMessage({ linkId: "chat-h", id: "h_sec", text: HOURLY_SECRET, sender: "peer", timestamp: 500, via: "datalink" });
      subMs.sync();
      expect(ftsTermsInDb(sub, HOURLY_SECRET)).toHaveLength(14);
      subMs.patchMessage("chat-h", "h_sec", () => ({ text: "ordinary replacement" }));
      subMs.putMessages(
        Array.from({ length: 300 }, (_, i) => ({ linkId: "chat-h", id: `h_${300 + i}`, text: `ordinary line ${300 + i}`, sender: "peer" as const, timestamp: 600 + i, via: "datalink" as const })),
      );
      subDb.close();
      await subStore.close();
      return sub;
    };

    // Younger than an hour: `deletedTextSince` survives restart in `meta` without folding prematurely.
    const freshDir = await makeDirty();
    expect(trigramsInDir(freshDir, HOURLY_SECRET)).toHaveLength(14);
    const freshMs = await openSqliteMessageStore(join(freshDir, "messages.sqlite"));
    expect(freshMs.deletedTextSince()).toBeTypeOf("number");
    const freshStore = await openPersistentIndexedDb(freshDir, { messageStore: freshMs });
    expect(freshMs.deletedTextSince()).toBeTypeOf("number");
    expect(trigramsInDir(freshDir, HOURLY_SECRET)).toHaveLength(14);
    await freshStore.close();

    const startDir = await makeDirty();
    const writeDir = await makeDirty();
    const closeDir = await makeDirty();

    const writeMs = await openSqliteMessageStore(join(writeDir, "messages.sqlite"));
    const writeStore = await openPersistentIndexedDb(writeDir, { messageStore: writeMs });
    const writeDb = await db(writeStore.factory);

    const closeMs = await openSqliteMessageStore(join(closeDir, "messages.sqlite"));
    const closeStore = await openPersistentIndexedDb(closeDir, { messageStore: closeMs });

    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(realNow + 2 * 60 * 60_000);
    try {
      // At start (even with no journal.bin).
      const startMs = await openSqliteMessageStore(join(startDir, "messages.sqlite"));
      const startStore = await openPersistentIndexedDb(startDir, { messageStore: startMs });
      expect(startMs.deletedTextSince()).toBeUndefined();
      expect(ftsTermsInDb(startDir, HOURLY_SECRET)).toEqual([]);
      expect(trigramsInDir(startDir, HOURLY_SECRET)).toEqual([]);
      await startStore.close();

      // At the next IndexedDB write.
      await tx(writeDb, ["settings"], (s) => { s.settings.put("v", "k"); });
      await writeStore.flush();
      expect(writeMs.deletedTextSince()).toBeUndefined();
      expect(ftsTermsInDb(writeDir, HOURLY_SECRET)).toEqual([]);
      expect(trigramsInDir(writeDir, HOURLY_SECRET)).toEqual([]);
      writeDb.close();
      await writeStore.close();

      // At close.
      await closeStore.close();
      expect(ftsTermsInDb(closeDir, HOURLY_SECRET)).toEqual([]);
      expect(trigramsInDir(closeDir, HOURLY_SECRET)).toEqual([]);
    } finally {
      nowSpy.mockRestore();
    }

    // Idle daemon with zero IndexedDB writes: the scheduled DELETE_FOLD_MS timer folds and optimizes messages_fts.
    const idleDir = folder();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      const idleMs = await openSqliteMessageStore(join(idleDir, "messages.sqlite"));
      const idleStore = await openPersistentIndexedDb(idleDir, { messageStore: idleMs });
      idleMs.putMessages(
        Array.from({ length: 300 }, (_, i) => ({ linkId: "chat-i", id: `i_${i}`, text: `ordinary line ${i}`, sender: "peer" as const, timestamp: i + 1, via: "datalink" as const })),
      );
      idleMs.putMessage({ linkId: "chat-i", id: "i_sec", text: HOURLY_SECRET, sender: "peer", timestamp: 500, via: "datalink" });
      idleMs.sync();
      expect(ftsTermsInDb(idleDir, HOURLY_SECRET)).toHaveLength(14);
      idleMs.deleteMessage("chat-i", "i_sec");
      idleMs.putMessages(
        Array.from({ length: 300 }, (_, i) => ({ linkId: "chat-i", id: `i_${300 + i}`, text: `ordinary line ${300 + i}`, sender: "peer" as const, timestamp: 600 + i, via: "datalink" as const })),
      );
      idleMs.sync();
      expect(trigramsInDir(idleDir, HOURLY_SECRET)).toHaveLength(14);

      vi.advanceTimersByTime(60 * 60_000 + 100);
      vi.useRealTimers();
      await idleStore.flush();
      expect(idleMs.deletedTextSince()).toBeUndefined();
      expect(ftsTermsInDb(idleDir, HOURLY_SECRET)).toEqual([]);
      expect(trigramsInDir(idleDir, HOURLY_SECRET)).toEqual([]);
      await idleStore.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("a fold that scrubs (`message delete --purge`) leaves no copy of a message written over or deleted in rows.db's pages", async () => {
    // `secure_delete` zeroes the cell a delete frees, but not every copy a page's rebalancing left in its unused space:
    // after a few thousand writes, one text gone from every row was still in a page of the file (agents#5946).
    const dir = folder();
    const store = await openPersistentIndexedDb(dir);
    opened.push(store);
    const d = await db(store.factory);
    let seed = 1;
    const random = (below: number) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % below; };
    const live = new Map<string, string | null>(), gone: string[] = [];
    const drop = (id: string) => { const text = live.get(id); if (text) gone.push(text); };
    for (let round = 0, n = 0; round < 300; round++) {
      await tx(d, ["messages"], (s) => {
        for (let op = 0; op < 10; op++) {
          const ids = [...live.keys()], kind = ids.length < 5 ? 0 : random(10);
          const id = kind < 5 ? `m${String(random(1_000_000)).padStart(7, "0")}` : ids[random(ids.length)]!;
          drop(id);
          if (kind < 5) { const text = `gone-${n++}-secret`; live.set(id, text); s.messages.put({ linkId: "chat", id, timestamp: n, text: `${text} `.padEnd(50 + random(900), "y") }); }
          else if (kind < 8) { live.set(id, null); s.messages.put({ linkId: "chat", id, timestamp: n, text: "".padEnd(20 + random(900), "d"), deleted: true }); }
          else { live.delete(id); s.messages.delete(["chat", id]); }
        }
      });
    }
    d.close();
    await store.compact({ scrub: true });
    const bytes = readFileSync(join(dir, "rows.db"));
    expect(gone.length).toBeGreaterThan(900);
    expect(gone.filter((text) => bytes.includes(`${text} `))).toEqual([]);
  });

  it("scrubs asked at once (`message delete --purge` x 6) write rows.db again once or twice, and each one's delete is gone", async () => {
    // Each wrote rows.db whole on the thread: ten at once held a daemon of 100,000 messages 15 s.
    const dir = folder();
    const store = await openPersistentIndexedDb(dir);
    opened.push(store);
    const d = await db(store.factory);
    await tx(d, ["messages"], (s) => { for (let i = 0; i < 6; i++) s.messages.put({ linkId: "chat", id: `m${i}`, text: `purged-${i}-secret` }); });
    await store.compact();
    const scrubs = vi.spyOn(TreeFile.prototype, "scrub");
    try {
      await Promise.all(Array.from({ length: 6 }, (_, i) => tx(d, ["messages"], (s) => s.messages.delete(["chat", `m${i}`])).then(() => store.compact({ scrub: true }))));
      expect(scrubs.mock.calls.length).toBeLessThanOrEqual(2);
    } finally { scrubs.mockRestore(); }
    d.close();
    const bytes = readFileSync(join(dir, "rows.db"));
    for (let i = 0; i < 6; i++) expect(bytes.includes(`purged-${i}-secret`), `m${i}`).toBe(false);
  });

  /** A store whose messages m0…m{n-1} say `purged-<i>-secret`, folded, and whether rows.db still holds message i's text. */
  const purgeable = async (n: number) => {
    const dir = folder();
    const store = await openPersistentIndexedDb(dir);
    opened.push(store);
    const d = await db(store.factory);
    await tx(d, ["messages"], (s) => { for (let i = 0; i < n; i++) s.messages.put({ linkId: "chat", id: `m${i}`, text: `purged-${i}-secret` }); });
    await store.compact();
    return { store, d, gone: (i: number) => !readFileSync(join(dir, "rows.db")).includes(`purged-${i}-secret`) };
  };

  it("a scrub asked after the one before answered scrubs again: its delete is gone from rows.db too", async () => {
    const { store, d, gone } = await purgeable(2);
    await tx(d, ["messages"], (s) => s.messages.delete(["chat", "m0"]));
    await store.compact({ scrub: true });
    await tx(d, ["messages"], (s) => s.messages.delete(["chat", "m1"]));
    await store.compact({ scrub: true });
    d.close();
    expect([gone(0), gone(1)]).toEqual([true, true]);
  });

  it("a scrub asked while another's snapshot is written does not join it: that one captured the store before its delete", async () => {
    const { store, d, gone } = await purgeable(1);
    let reached!: () => void, release!: () => void;
    const begun = new Promise<void>((resolve) => { reached = resolve; });
    disk.snapshotSync = () => { disk.snapshotSync = null; reached(); return new Promise<void>((resolve) => { release = resolve; }); };
    try {
      const first = store.compact({ scrub: true });
      await begun;
      // Its `complete` waits behind the fold (a write committed meanwhile is on the disk only after it): not awaited here.
      const deleted = tx(d, ["messages"], (s) => s.messages.delete(["chat", "m0"]));
      const second = store.compact({ scrub: true });
      // Its settle gives up (CLOSE_WAIT_MS) while the first is still held: it asks while that one runs.
      const now = Date.now.bind(Date);
      const clock = vi.spyOn(Date, "now").mockImplementation(() => now() + 6_000);
      await new Promise((resolve) => setTimeout(resolve, 50));
      clock.mockRestore();
      release();
      await Promise.all([first, deleted, second]);
    } finally { disk.snapshotSync = null; }
    d.close();
    expect(gone(0)).toBe(true);
  });

  it("a scrub that failed is not joined by the purges after it: the next one scrubs", async () => {
    const { store, d, gone } = await purgeable(3);
    const scrubs = vi.spyOn(TreeFile.prototype, "scrub").mockImplementationOnce(() => { throw new Error("disk full"); });
    try {
      const results = await Promise.allSettled([0, 1].map((i) => tx(d, ["messages"], (s) => s.messages.delete(["chat", `m${i}`])).then(() => store.compact({ scrub: true }))));
      expect(results[0]!.status).toBe("rejected");
    } finally { scrubs.mockRestore(); }
    await tx(d, ["messages"], (s) => s.messages.delete(["chat", "m2"]));
    await store.compact({ scrub: true });
    d.close();
    expect([gone(0), gone(1), gone(2)]).toEqual([true, true, true]);
  });

  it("a deleted chat and its messages leave the journal once the snapshot is an hour old, at a start, a write or a close", async () => {
    const chats = (factory: IDBFactory) => new Promise<IDBDatabase>((resolve, reject) => {
      const request = factory.open("ghostly", 1);
      request.onupgradeneeded = () => {
        request.result.createObjectStore("links", { keyPath: "id" });
        request.result.createObjectStore("messages", { keyPath: ["linkId", "id"] }).createIndex("byLink", "linkId");
        request.result.createObjectStore("settings");
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const held = (dir: string) => readdirSync(dir).filter((name) => { const bytes = readFileSync(join(dir, name)); return bytes.includes("gone-seed") || bytes.includes("gone-text"); });
    const age = (dir: string) => { const then = (Date.now() - 2 * 60 * 60_000) / 1000; utimesSync(join(dir, "snapshot.bin"), then, then); };
    /** A profile whose chat (its seed in the row) and message were written, then deleted, and the store closed. */
    const removed = async () => {
      const dir = folder();
      const store = await openPersistentIndexedDb(dir);
      const d = await chats(store.factory);
      await store.compact();
      await tx(d, ["links", "messages"], (s) => { s.links.put({ id: "chat-1", seed: "gone-seed" }); s.messages.put({ linkId: "chat-1", id: "m1", text: "gone-text" }); });
      await tx(d, ["links", "messages"], (s) => { s.links.delete("chat-1"); s.messages.delete(IDBKeyRange.bound(["chat-1"], ["chat-1", []])); });
      d.close();
      await store.close();
      return dir;
    };

    // A snapshot younger than an hour: the short journal is kept, as it is for any write.
    const fresh = await removed();
    expect(held(fresh)).toEqual(["journal.bin"]);
    const kept = await openPersistentIndexedDb(fresh);
    opened.push(kept);
    expect(held(fresh)).toEqual(["journal.bin"]);

    // At a start.
    const start = await removed();
    age(start);
    const started = await openPersistentIndexedDb(start);
    opened.push(started);
    expect(held(start)).toEqual([]);
    expect(await read((await chats(started.factory)).transaction("links").objectStore("links").count())).toBe(0);

    // At the next write, while the store is in use: what came before the delete goes with it.
    const write = await removed();
    const running = await openPersistentIndexedDb(write);
    opened.push(running);
    age(write);
    await tx(await chats(running.factory), ["settings"], (s) => { s.settings.put(1, "k"); });
    await running.flush();
    expect(held(write)).toEqual([]);

    // At a close.
    const close = await removed();
    const closing = await openPersistentIndexedDb(close);
    age(close);
    await closing.close();
    expect(held(close)).toEqual([]);

    // A journal with nothing taken away is kept however old the snapshot: a fold costs a large profile a second.
    const dir = folder();
    const store = await openPersistentIndexedDb(dir);
    const d = await chats(store.factory);
    await store.compact();
    await tx(d, ["links", "messages"], (s) => { s.links.put({ id: "chat-2", seed: "kept" }); s.messages.put({ linkId: "chat-2", id: "m1", text: "kept" }); });
    d.close();
    await store.close();
    age(dir);
    const snapshot = statSync(join(dir, "snapshot.bin")).mtimeMs;
    opened.push(await openPersistentIndexedDb(dir));
    expect(statSync(join(dir, "snapshot.bin")).mtimeMs).toBe(snapshot);
    expect(readFileSync(join(dir, "journal.bin")).includes("kept")).toBe(true);
  });

  it("a secret written over in the settings and a deleted service leave the journal once the snapshot is an hour old", async () => {
    const profile = (factory: IDBFactory) => new Promise<IDBDatabase>((resolve, reject) => {
      const request = factory.open("ghostly", 1);
      request.onupgradeneeded = () => {
        request.result.createObjectStore("services", { keyPath: "id" });
        request.result.createObjectStore("settings");
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const held = (dir: string) => readdirSync(dir).filter((name) => readFileSync(join(dir, name)).includes("gone-"));
    const age = (dir: string) => { const then = (Date.now() - 2 * 60 * 60_000) / 1000; utimesSync(join(dir, "snapshot.bin"), then, then); };
    /** `x401 credential remove` and `settings set iceServers` write their row again without the secret; `service remove` deletes it. */
    const removed = async () => {
      const dir = folder();
      const store = await openPersistentIndexedDb(dir);
      const d = await profile(store.factory);
      await store.compact();
      await tx(d, ["services", "settings"], (s) => {
        s.settings.put({ credentials: [{ id: "c1", holderKey: { secret: { sealed: "gone-sealed", deviceKey: "gone-device-key" } } }] }, "x401Credentials");
        s.settings.put({ iceServers: [{ urls: "turn:relay.example", username: "u", credential: "gone-turn" }] }, "settings");
        s.services.put({ id: "svc-1", seed: "gone-service" });
      });
      await tx(d, ["services", "settings"], (s) => {
        s.settings.put({ credentials: [] }, "x401Credentials");
        s.settings.put({ iceServers: [] }, "settings");
        s.services.delete("svc-1");
      });
      d.close();
      await store.close();
      return dir;
    };

    // A snapshot younger than an hour: the short journal is kept.
    const fresh = await removed();
    opened.push(await openPersistentIndexedDb(fresh));
    expect(held(fresh)).toEqual(["journal.bin"]);

    // At a start.
    const start = await removed();
    age(start);
    const started = await openPersistentIndexedDb(start);
    opened.push(started);
    expect(held(start)).toEqual([]);
    expect(await read((await profile(started.factory)).transaction("settings").objectStore("settings").get("x401Credentials"))).toEqual({ credentials: [] });

    // At the next write, while the store is in use.
    const write = await removed();
    const running = await openPersistentIndexedDb(write);
    opened.push(running);
    age(write);
    await tx(await profile(running.factory), ["services"], (s) => { s.services.put({ id: "svc-2" }); });
    await running.flush();
    expect(held(write)).toEqual([]);

    // At a close.
    const close = await removed();
    const closing = await openPersistentIndexedDb(close);
    age(close);
    await closing.close();
    expect(held(close)).toEqual([]);
  });

  it("a chat delete or a settings write that commits while the fold's snapshot is written still leaves the disk once that snapshot is an hour old", async () => {
    const profile = (factory: IDBFactory) => new Promise<IDBDatabase>((resolve, reject) => {
      const request = factory.open("ghostly", 1);
      request.onupgradeneeded = () => {
        request.result.createObjectStore("links", { keyPath: "id" });
        request.result.createObjectStore("settings");
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const held = (dir: string, word: string) => readdirSync(dir).filter((name) => readFileSync(join(dir, name)).includes(word));
    const age = (dir: string) => { const then = (Date.now() - 2 * 60 * 60_000) / 1000; utimesSync(join(dir, "snapshot.bin"), then, then); };
    const left: Record<string, string[]> = {};
    try {
      // `chat remove` deletes the chat's row; `x401 credential remove` writes the settings again without the secret.
      // "after": the same once the fold is done, which was folded as it is now before the fold was written off the thread.
      for (const when of ["during", "after"] as const) for (const what of ["chat", "settings"] as const) {
        const dir = folder();
        const store = await openPersistentIndexedDb(dir);
        opened.push(store);
        const d = await profile(store.factory);
        await tx(d, ["links", "settings"], (s) => { s.links.put({ id: "chat-1", seed: "gone-chat" }); s.settings.put({ x401: "gone-settings" }, "settings"); });
        // The fold's snapshot, taken with both, waits to be synced until the delete has committed.
        let release = () => {};
        const writing = new Promise<void>((reached) => {
          disk.snapshotSync = () => { reached(); return new Promise<void>((go) => { release = go; }); };
        });
        const folding = store.compact();
        await writing;
        if (when === "after") { release(); await folding; }
        const removing = tx(d, ["links", "settings"], (s) => { if (what === "chat") s.links.delete("chat-1"); else s.settings.put({}, "settings"); });
        // Committed: a transaction started after it reads what it did (its `complete` waits for the fold).
        const now = d.transaction(["links", "settings"]);
        expect(await read(what === "chat" ? now.objectStore("links").get("chat-1") : now.objectStore("settings").get("settings"))).toEqual(what === "chat" ? undefined : {});
        release();
        await folding;
        await removing;
        disk.snapshotSync = null;
        expect(held(dir, `gone-${what}`)).toEqual(["snapshot.bin"]);
        // An hour on, the next write folds the delete in.
        age(dir);
        await tx(d, ["links"], (s) => { s.links.put({ id: "chat-2" }); });
        await store.flush();
        left[`${what} ${when} the fold`] = held(dir, `gone-${what}`);
      }
    } finally { disk.snapshotSync = null; }
    expect(left).toEqual({ "chat during the fold": [], "settings during the fold": [], "chat after the fold": [], "settings after the fold": [] });
  });

  it("a transaction over a store kept on disk and a held one that waits behind the fold is all or nothing in a process killed while its snapshot is written", async () => {
    const profile = (factory: IDBFactory) => new Promise<IDBDatabase>((resolve, reject) => {
      const request = factory.open("ghostly", 1);
      request.onupgradeneeded = () => {
        request.result.createObjectStore("files", { keyPath: "id" });
        request.result.createObjectStore("fileState", { keyPath: "id" });
        request.result.createObjectStore("settings");
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const dir = folder();
    const store = await openPersistentIndexedDb(dir);
    opened.push(store);
    const d = await profile(store.factory);
    // A file's record (held) and its state (rows.db), and a settings write: the journal holds a delete.
    await tx(d, ["files", "fileState"], (s) => { s.files.put({ id: "f1" }); s.fileState.put({ id: "f1", state: "done" }); });
    await tx(d, ["settings"], (s) => { s.settings.put({}, "settings"); });
    await store.flush();
    // The snapshot an hour old: the next entry written folds the store, which waits for that entry's sync.
    const then = (Date.now() - 2 * 60 * 60_000) / 1000;
    utimesSync(join(dir, "snapshot.bin"), then, then);
    let synced = () => {};
    disk.held = new Promise<void>((go) => { synced = go; });
    let written = () => {};
    const writing = new Promise<void>((reached) => {
      disk.snapshotSync = () => { disk.snapshotSync = null; reached(); return new Promise<void>((go) => { written = go; }); };
    });
    try {
      const renamed = tx(d, ["files"], (s) => { s.files.put({ id: "f1", name: "a.txt" }); });
      await new Promise((resolve) => setTimeout(resolve, 20));
      // `file delete`, its two stores in one transaction, waits behind the fold.
      const deleting = tx(d, ["files", "fileState"], (s) => { s.files.delete("f1"); s.fileState.delete("f1"); });
      await new Promise((resolve) => setTimeout(resolve, 20));
      disk.held = null;
      synced();
      await writing;
      // The folder as a process killed while the fold's snapshot is written leaves it.
      const killed = copyOf(dir);
      written();
      await store.flush();
      await renamed;
      await deleting;
      const after = await profile(await open(killed));
      const t = after.transaction(["files", "fileState"]);
      // The file and its state as they were before the delete, which never completed: not its state gone, its record kept.
      expect({ file: await read(t.objectStore("files").get("f1")), state: await read(t.objectStore("fileState").get("f1")) })
        .toEqual({ file: { id: "f1", name: "a.txt" }, state: { id: "f1", state: "done" } });
    } finally { disk.held = null; disk.snapshotSync = null; }
    // And once the fold is done, the delete is whole after a kill.
    const t = (await profile(await open(copyOf(dir)))).transaction(["files", "fileState"]);
    expect({ file: await read(t.objectStore("files").get("f1")), state: await read(t.objectStore("fileState").get("f1")) }).toEqual({ file: undefined, state: undefined });
  });

  it("a fold waits for a transaction running on a store held in memory: what it wrote is not kept when it then aborts", async () => {
    const dir = folder();
    const store = await openPersistentIndexedDb(dir);
    opened.push(store);
    const d = await db(store.factory);
    await tx(d, ["messages"], (s) => { s.messages.put({ linkId: "a", id: "1" }); });
    await store.flush();
    // The snapshot an hour old: the delete below folds the store.
    const then = Date.now() - 2 * 60 * 60_000;
    utimesSync(join(dir, "snapshot.bin"), then / 1000, then / 1000);
    const folded = () => statSync(join(dir, "snapshot.bin")).mtimeMs > then + 60_000;
    // A settings write that goes on with requests, turn after turn, until the fold is done (or a second), then aborts.
    const running = d.transaction("settings", "readwrite");
    const settings = running.objectStore("settings");
    settings.put("aborted secret", "secret");
    const until = Date.now() + 1_000;
    const aborted = new Promise<void>((resolve) => {
      running.onabort = () => resolve();
      const next = () => { settings.get("secret").onsuccess = () => (folded() || Date.now() > until ? running.abort() : next()); };
      next();
    });
    await tx(d, ["messages"], (s) => { s.messages.delete(["a", "1"]); });
    await aborted;
    await store.flush();
    expect(folded()).toBe(true);
    expect(readFileSync(join(dir, "snapshot.bin")).includes("aborted secret")).toBe(false);
    await store.close();
    const again = await db(await open(dir));
    expect(await read(again.transaction("settings").objectStore("settings").get("secret"))).toBeUndefined();
  });

  it("transactions that wait behind the fold are all or nothing in a process killed just before its snapshot takes the old one's place, or between their entries after", async () => {
    const profile = (factory: IDBFactory) => new Promise<IDBDatabase>((resolve, reject) => {
      const request = factory.open("ghostly", 1);
      request.onupgradeneeded = () => {
        request.result.createObjectStore("files", { keyPath: "id" });
        request.result.createObjectStore("fileState", { keyPath: "id" });
        request.result.createObjectStore("settings");
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const dir = folder();
    const store = await openPersistentIndexedDb(dir);
    opened.push(store);
    const d = await profile(store.factory);
    await tx(d, ["files", "fileState"], (s) => { s.files.put({ id: "f1" }); s.fileState.put({ id: "f1", state: "done" }); });
    await tx(d, ["settings"], (s) => { s.settings.put({}, "settings"); });
    await store.flush();
    // The snapshot an hour old: the next entry written folds the store, which waits for that entry's sync.
    const then = (Date.now() - 2 * 60 * 60_000) / 1000;
    utimesSync(join(dir, "snapshot.bin"), then, then);
    let synced = () => {};
    disk.held = new Promise<void>((go) => { synced = go; });
    const copies: Record<string, string> = {};
    disk.beforeRename = (to) => { if (to.endsWith("snapshot.bin")) { disk.beforeRename = null; copies["before the rename"] = copyOf(dir); } };
    try {
      const folding = tx(d, ["settings"], (s) => { s.settings.put({ v: 1 }, "settings"); });
      await new Promise((resolve) => setTimeout(resolve, 20));
      // A file renamed, then deleted: both wait behind the fold, which holds them both.
      const renamed = new Promise<void>((resolve, reject) => {
        const t = d.transaction(["files"], "readwrite");
        t.objectStore("files").put({ id: "f1", name: "a.txt" });
        // The folder as a process killed now leaves it: the rename's entry handled, the delete's not yet.
        t.oncomplete = () => { copies["between the entries"] = copyOf(dir); resolve(); };
        t.onabort = () => reject(t.error);
      });
      const deleting = tx(d, ["files", "fileState"], (s) => { s.files.delete("f1"); s.fileState.delete("f1"); });
      await new Promise((resolve) => setTimeout(resolve, 20));
      disk.held = null;
      synced();
      await folding;
      await renamed;
      await deleting;
      await store.flush();
    } finally { disk.held = null; disk.beforeRename = null; }
    const found: Record<string, unknown> = {};
    for (const [when, copy] of Object.entries(copies)) {
      const t = (await profile(await open(copy))).transaction(["files", "fileState"]);
      found[when] = { file: await read(t.objectStore("files").get("f1")), state: await read(t.objectStore("fileState").get("f1")) };
    }
    // The fold holds the delete, and rows.db with it: not the file's record back without its state.
    expect(found).toEqual({ "before the rename": { file: undefined, state: undefined }, "between the entries": { file: undefined, state: undefined } });
  });

  it("a fold whose VACUUM or rename failed is not, in a process killed later, what the transactions completed since come back to", async () => {
    const errors = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const found: Record<string, unknown> = {};
    try {
      for (const fault of ["vacuum", "rename"] as const) {
        const dir = folder();
        const store = await openPersistentIndexedDb(dir);
        opened.push(store);
        const d = await db(store.factory);
        await tx(d, ["messages", "settings"], (s) => { s.messages.put({ linkId: "a", id: "1", text: "before" }); s.settings.put("before", "name"); });
        // A purge's fold with no room for VACUUM's copy, or a backup's whose rename is refused: rows.db names its snapshot.
        const scrub = fault === "vacuum" ? vi.spyOn(TreeFile.prototype, "scrub").mockImplementationOnce(() => { throw new Error("database or disk is full"); }) : null;
        if (fault === "rename") faults.next.push("rename");
        await expect(store.compact({ scrub: fault === "vacuum" })).rejects.toThrow();
        scrub?.mockRestore();
        // Completed after it: the message's half in rows.db, the setting's in the journal.
        await tx(d, ["messages", "settings"], (s) => { s.messages.put({ linkId: "a", id: "2", text: "after" }); s.settings.put("after", "name"); });
        await store.flush();
        const t = (await db(await open(copyOf(dir)))).transaction(["messages", "settings"]);
        found[fault] = { name: await read(t.objectStore("settings").get("name")), message: (await read(t.objectStore("messages").get(["a", "2"])) as { text?: string } | undefined)?.text };
      }
    } finally { errors.mockRestore(); faults.next.length = 0; }
    expect(found).toEqual({ vacuum: { name: "after", message: "after" }, rename: { name: "after", message: "after" } });
  });

  it("a put a unique index refuses in a store kept on disk leaves the store writable by the next transaction", async () => {
    const dir = folder();
    const factory = await open(dir);
    const d = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = factory.open("ghostly", 1);
      request.onupgradeneeded = () => { request.result.createObjectStore("messages").createIndex("byU", "u", { unique: true }); };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    await tx(d, ["messages"], (s) => { s.messages.put({ u: 1 }, "a"); });
    // Refused, and the transaction goes on (`preventDefault`): it commits having written nothing.
    const refused = d.transaction("messages", "readwrite");
    refused.objectStore("messages").put({ u: 1 }, "b").onerror = (event) => event.preventDefault();
    await new Promise<void>((resolve, reject) => { refused.oncomplete = () => resolve(); refused.onabort = () => reject(refused.error); });
    await tx(d, ["messages"], (s) => { s.messages.put({ u: 2 }, "c"); });

    const again = await db(await open(dir));
    expect(await read(again.transaction("messages").objectStore("messages").getAllKeys())).toEqual(["a", "c"]);
  });

  for (const [how, first] of [
    ["its first put refused by a unique index", (s: IDBObjectStore) => { s.put({ u: 1 }, "b"); }],
    ["abort() in its first request's success", (s: IDBObjectStore) => { s.put({ u: 3 }, "b").onsuccess = () => s.transaction.abort(); }],
  ] as const) {
    it(`a write queued behind one that aborts inside its start (${how}) on a store kept on disk waits for that abort and commits`, async () => {
      // The aborted one's layer on the store goes with its `abort` event, a task later: started before it, the write
      // after it met that layer and was aborted ("Two transactions wrote one store kept on disk at once").
      const dir = folder();
      const factory = await open(dir);
      const d = await new Promise<IDBDatabase>((resolve, reject) => {
        const request = factory.open("ghostly", 1);
        request.onupgradeneeded = () => { request.result.createObjectStore("messages").createIndex("byU", "u", { unique: true }); };
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      await tx(d, ["messages"], (s) => { s.messages.put({ u: 1 }, "a"); });
      const aborted = d.transaction("messages", "readwrite");
      first(aborted.objectStore("messages"));
      const after = tx(d, ["messages"], (s) => { s.messages.put({ u: 2 }, "c"); });
      await new Promise<void>((resolve) => { aborted.onabort = () => resolve(); });
      await after;

      const again = await db(await open(dir));
      expect(await read(again.transaction("messages").objectStore("messages").getAllKeys())).toEqual(["a", "c"]);
    });
  }

  it("an index added by an upgrade to a store that holds messages is built in rows.db, and kept across a restart", async () => {
    const dir = folder();
    const store = await openPersistentIndexedDb(dir);
    const d = await db(store.factory);
    for (let i = 0; i < 12; i++) await tx(d, ["messages"], (s) => { s.messages.put(message(i)); });
    d.close();
    (await upgrade(store.factory, 2, (u) => { u.objectStore("messages").createIndex("byCard", "card.kind"); })).close();
    // In rows.db with the snapshot the schema change asked for.
    await store.flush();
    expect(await entryCount(dir, "byCard")).toBe(3);
    await store.close();
    const again = await openPersistentIndexedDb(dir);
    opened.push(again);
    const reopened = await upgrade(again.factory, 2, () => {});
    expect((await read(reopened.transaction("messages").objectStore("messages").index("byCard").getAll("task"))).map((m) => (m as { id: string }).id)).toEqual(["m000", "m004", "m008"]);
  });

  it("moves a profile of format 1 to rows.db at its first open, and exports format 1 with every value for a backup", async () => {
    const dir = folder();
    // As an older ghostly left it: every value inline.
    const old = await openPersistentIndexedDb(dir, { rowsOnDisk: () => false });
    for (let i = 0; i < 12; i++) await tx(await db(old.factory), ["messages"], (s) => { s.messages.put(message(i)); });
    const values = await all(old.factory);
    await old.compact();
    await old.close();
    expect(snapshotOf(dir).format).toBe(1);
    expect(messagesIn(dir).records).toHaveLength(12);

    const store = await openPersistentIndexedDb(dir);
    opened.push(store);
    expect(snapshotOf(dir).format).toBe(3);
    expect(messagesIn(dir).records).toEqual([]);
    expect(await entryCount(dir)).toBe(12);
    expect(await all(store.factory)).toEqual(values);

    // A backup's store: format 1, which any ghostly restores, with what rows.db held.
    const exported = join(folder(), "store.bin");
    await store.exportSnapshot(exported);
    const copy = folder();
    cpSync(exported, join(copy, "snapshot.bin"));
    expect(snapshotOf(copy).format).toBe(1);
    const elsewhere = await openPersistentIndexedDb(copy, { rowsOnDisk: () => false });
    opened.push(elsewhere);
    expect(await all(elsewhere.factory)).toEqual(values);
  });

  it("gives back as it was an object a contact's data gave the Blob marker's key: after a kill, a restart, and a backup restored", async () => {
    const marked = { t: "group-msg", c: "AAAA", __ghostlyBlob: "x" };
    const lookalike = { __ghostlyBlob: { type: "text/plain", bytes: new Uint8Array([104, 105]) } };
    const kept = { __ghostlyBlob: { kept: { a: 1 } } };
    const group = { store: [marked, lookalike, kept], file: new Blob(["hi"], { type: "text/plain" }) };
    const messages = [{ ...message(0), ...marked }, { ...message(1), extra: lookalike }, { ...message(2), extra: kept }];
    const same = async (factory: IDBFactory) => {
      const d = await db(factory);
      try {
        const value = await read(d.transaction("settings").objectStore("settings").get("group")) as typeof group;
        expect(value.store).toEqual(group.store);
        expect(value.file).toBeInstanceOf(Blob);
        expect(await value.file.text()).toBe("hi");
      } finally { d.close(); }
      expect(await all(factory)).toEqual(messages);
    };
    const dir = folder();
    const store = await openPersistentIndexedDb(dir);
    opened.push(store);
    await tx(await db(store.factory), ["messages", "settings"], (s) => { for (const m of messages) s.messages.put(m); s.settings.put(group, "group"); });
    await store.flush();
    // Killed before rows.db took the messages: the next start replays them into it.
    const crashed = copyOf(dir);
    const replayed = await openPersistentIndexedDb(crashed);
    opened.push(replayed);
    await same(replayed.factory);
    await applied();
    await store.compact();
    await store.close();
    const again = await openPersistentIndexedDb(dir);
    opened.push(again);
    await same(again.factory);

    const exported = join(folder(), "store.bin");
    await again.exportSnapshot(exported);
    const copy = folder();
    cpSync(exported, join(copy, "snapshot.bin"));
    const restored = await openPersistentIndexedDb(copy);
    opened.push(restored);
    await same(restored.factory);
  });

  it("a backup's store carries no chat's ratchet (WISP 4xx), and keeps the rest of the chat", async () => {
    const dir = folder();
    const store = await openPersistentIndexedDb(dir);
    opened.push(store);
    const d = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = store.factory.open("ghostly", 1);
      request.onupgradeneeded = () => { request.result.createObjectStore("links", { keyPath: "id" }); };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    await tx(d, ["links"], (s) => { s.links.put({ id: "chat", seedB64: "seed", ratchetState: { v: 1, skipped: [{ k: "a kept key" }] } }); });
    d.close();
    const exported = join(folder(), "store.bin");
    await store.exportSnapshot(exported);
    expect(readFileSync(exported).toString("latin1")).not.toContain("a kept key");
    const copy = folder();
    cpSync(exported, join(copy, "snapshot.bin"));
    const elsewhere = await openPersistentIndexedDb(copy, { rowsOnDisk: () => false });
    opened.push(elsewhere);
    const links = await new Promise<unknown[]>((resolve, reject) => {
      const request = elsewhere.factory.open("ghostly");
      request.onsuccess = () => { const all = request.result.transaction("links").objectStore("links").getAll(); all.onsuccess = () => resolve(all.result); all.onerror = () => reject(all.error); };
      request.onerror = () => reject(request.error);
    });
    expect(links).toEqual([{ id: "chat", seedB64: "seed" }]);
  });

  it("a backup's export leaves the event loop turns while it reads rows.db, and holds the store as it was when it began", async () => {
    const dir = folder();
    const store = await openPersistentIndexedDb(dir);
    opened.push(store);
    const d = await db(store.factory);
    await tx(d, ["messages", "settings"], (s) => { for (let i = 0; i < 3000; i++) s.messages.put(message(i)); s.settings.put("before", "mark"); });
    const before = await all(store.factory);
    // The export's first read of rows.db: from then on, each turn of the event loop is one the export left to others,
    // and the first of them writes both kinds of store (one kept in rows.db, one in memory). Relaxed: its `complete`
    // says it is in the store, not that a disk sync is done; a slow runner's sync outlasted the export (CI on ARM64).
    const range = vi.spyOn(TreeFile.prototype, "range");
    let turns = 0, done = false, landed = false, wrote: Promise<void> | undefined;
    const spin = () => {
      if (done) return;
      if (range.mock.calls.length > 0) {
        turns++;
        wrote ??= tx(d, ["messages", "settings"], (s) => { s.messages.put(message(3000)); s.messages.delete(["chat-0", "m000"]); s.settings.put("after", "mark"); }, { durability: "relaxed" }).then(() => { landed = true; });
      }
      setImmediate(spin);
    };
    setImmediate(spin);
    const exported = join(folder(), "store.bin");
    // A disk that takes 100 ms to sync, as a slow runner's.
    disk.syncMs = 100;
    try { await store.exportSnapshot(exported); } finally { done = true; range.mockRestore(); disk.syncMs = 0; }
    const landedDuring = landed;
    await wrote;
    expect(turns).toBeGreaterThan(5);
    expect(landedDuring).toBe(true);
    expect(await all(store.factory)).toHaveLength(3000);

    // The export holds neither half of the write that landed while it ran.
    const copy = folder();
    cpSync(exported, join(copy, "snapshot.bin"));
    const elsewhere = await openPersistentIndexedDb(copy, { rowsOnDisk: () => false });
    opened.push(elsewhere);
    expect(await all(elsewhere.factory)).toEqual(before);
    const there = await db(elsewhere.factory);
    expect(await read(there.transaction("settings").objectStore("settings").get("mark"))).toBe("before");
    there.close();
    d.close();
  });

  it("a backup's export is serialized and written a page at a time, never whole, and restores as one snapshot", async () => {
    const dir = folder();
    const store = await openPersistentIndexedDb(dir);
    opened.push(store);
    const d = await db(store.factory);
    // An object held twice in one value, which v8 writes once and then as a reference to it: the copy reads the same.
    const shared = { bytes: new Uint8Array([7, 7, 7]), list: [1, 2] };
    await tx(d, ["messages", "settings"], (s) => {
      for (let i = 0; i < 3000; i++) s.messages.put(i === 5 ? { ...message(i), a: shared, b: shared, c: new Map([["c", shared]]) } : message(i));
      for (let i = 0; i < 3000; i++) s.settings.put({ i, text: `setting ${i} é漢`, ...(i % 1000 === 7 && { a: shared, b: [shared, shared.list] }) }, `k${i}`);
    });
    const before = await all(store.factory);
    // The bytes handed to the export's file at once: each a buffer the export held whole.
    const exported = join(folder(), "store.bin");
    const handle = await openFile(join(folder(), "probe"), "w");
    const file = Object.getPrototypeOf(handle) as FileHandle;
    await handle.close();
    const sizes: number[] = [];
    const bytes = (data: unknown) => (Array.isArray(data) ? data.reduce((sum: number, part: Uint8Array) => sum + part.length, 0) : (data as Uint8Array).length);
    const spies = (["write", "writev", "writeFile"] as const).map((method) => {
      const original = file[method] as (...args: unknown[]) => unknown;
      return vi.spyOn(file, method).mockImplementation(function (this: FileHandle, ...args: unknown[]) { sizes.push(bytes(args[0])); return original.apply(this, args); } as never);
    });
    try { await store.exportSnapshot(exported); } finally { for (const spy of spies) spy.mockRestore(); }
    expect(sizes.reduce((sum, size) => sum + size, 0)).toBe(statSync(exported).size);
    // Built whole and serialized in one turn, the export held the store as objects and its serialized copy at once.
    expect(Math.max(...sizes)).toBeLessThan(statSync(exported).size / 8);

    const copy = folder();
    cpSync(exported, join(copy, "snapshot.bin"));
    expect(snapshotOf(copy).format).toBe(1);
    const elsewhere = await openPersistentIndexedDb(copy, { rowsOnDisk: () => false });
    opened.push(elsewhere);
    expect(await all(elsewhere.factory)).toEqual(before);
    const there = await db(elsewhere.factory);
    expect(await read(there.transaction("messages").objectStore("messages").get(["chat-2", "m005"]))).toEqual({ ...message(5), a: shared, b: shared, c: new Map([["c", shared]]) });
    expect(await read(there.transaction("settings").objectStore("settings").get("k2007"))).toEqual({ i: 2007, text: "setting 2007 é漢", a: shared, b: [shared, shared.list] });
    expect(await read(there.transaction("settings").objectStore("settings").getAll())).toHaveLength(3000);
    there.close();
    d.close();
  });

  it("a fold while a backup's export reads rows.db syncs what the export's reader held back in the WAL", async () => {
    const sqlite = await import("node:sqlite");
    const path = join(folder(), "rows.db");
    const trees = openTreeFile(sqlite, path, Error);
    const tree = trees.tree(trees.treeId("ghostly", "messages"), true, false);
    tree.put({ key: "a", value: 1 });
    trees.complete(null, 1);
    trees.apply(1);
    const reader = openTreeReader(sqlite, path, Error);
    try {
      tree.put({ key: "b", value: 2 });
      trees.complete(null, 2);
      trees.apply(2);
      // The checkpoint stops at the reader's point: the entry after it is only in the WAL, which must be on disk.
      const before = syncs.count;
      trees.sync();
      expect(syncs.count).toBe(before + 1);
      expect([...tree.at(reader).getAllRecords()]).toEqual([{ key: "a", value: 1 }]);
    } finally { reader.db.close(); trees.db.close(); }
  });

  describe("a chat's old ratchet states (WISP 4xx) do not stay on the disk", () => {
    const HOUR = 60 * 60_000;
    const links = async (store: PersistentIndexedDb) => new Promise<IDBDatabase>((resolve, reject) => {
      const request = store.factory.open("ghostly", 1);
      request.onupgradeneeded = () => { request.result.createObjectStore("links", { keyPath: "id" }); };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const save = (d: IDBDatabase, key: string) => tx(d, ["links"], (s) => { s.links.put({ id: "chat", ratchetState: { v: 1, current: { rk: key } } }); });
    const age = (dir: string, ms: number) => { const then = new Date(Date.now() - ms); utimesSync(join(dir, "snapshot.bin"), then, then); };
    const onDisk = (dir: string, name: string) => (existsSync(join(dir, name)) ? readFileSync(join(dir, name)).toString("latin1") : "");
    const start = async (dir: string) => {
      const store = await openPersistentIndexedDb(dir);
      opened.push(store);
      const d = await links(store);
      await store.flush();
      return { store, d };
    };

    it("a new state folds the journal once the snapshot is an hour old, and the row reads as it was saved", async () => {
      const dir = folder();
      const { store, d } = await start(dir);
      await save(d, "the old root key");
      age(dir, HOUR);
      await save(d, "the new root key");
      await store.flush();
      expect(onDisk(dir, "journal.bin")).not.toContain("the old root key");
      expect(onDisk(dir, "snapshot.bin")).not.toContain("the old root key");
      d.close();
      await store.close();
      const again = await start(dir);
      expect(await read(again.d.transaction("links").objectStore("links").get("chat"))).toEqual({ id: "chat", ratchetState: { v: 1, current: { rk: "the new root key" } } });
    });

    it("a close folds a journal that holds one once the snapshot is an hour old", async () => {
      const dir = folder();
      const { store, d } = await start(dir);
      await save(d, "the old root key");
      await save(d, "the new root key");
      age(dir, HOUR);
      d.close();
      await store.close();
      expect(onDisk(dir, "journal.bin")).not.toContain("the old root key");
      expect(onDisk(dir, "snapshot.bin")).not.toContain("the old root key");
    });

    it("a start folds what a killed process left, once the snapshot is an hour old", async () => {
      const dir = folder();
      const { d } = await start(dir);
      await save(d, "the old root key");
      await save(d, "the new root key");
      const killed = folder();
      cpSync(dir, killed, { recursive: true });
      age(killed, HOUR);
      const { store: again } = await start(killed);
      expect(again.recovered).toBe(true);
      expect(onDisk(killed, "journal.bin")).not.toContain("the old root key");
      expect(onDisk(killed, "snapshot.bin")).not.toContain("the old root key");
    });

    it("a write that commits while the fold waits in the queue completes once it is on the disk: a process killed at its `complete` keeps it", async () => {
      const dir = folder();
      const { d } = await start(dir);
      await save(d, "the old root key");
      age(dir, HOUR);
      // This state's entry, with the snapshot an hour old, puts a fold in the queue; it waits for that entry's sync (a
      // busy disk's).
      disk.syncMs = 50;
      const killed = folder();
      try {
        const ratchet = save(d, "the new root key");
        // A text heard meanwhile: the engine tells the contact it has it at this `complete`. A kill there leaves the folder as it is.
        const text = new Promise<void>((resolve, reject) => {
          const t = d.transaction("links", "readwrite");
          t.objectStore("links").put({ id: "other", text: "a text heard" });
          t.oncomplete = () => { cpSync(dir, killed, { recursive: true }); resolve(); };
          t.onabort = t.onerror = () => reject(t.error);
        });
        await Promise.all([ratchet, text]);
      } finally { disk.syncMs = 0; }
      const again = await start(killed);
      expect(await read(again.d.transaction("links").objectStore("links").get("other"))).toEqual({ id: "other", text: "a text heard" });
    });

    it("a queued write the disk refuses completes once the store is folded into a snapshot that holds it", async () => {
      const dir = folder();
      const { d } = await start(dir);
      await save(d, "the old root key");
      age(dir, HOUR);
      const lines: string[] = [];
      const errors = vi.spyOn(process.stderr, "write").mockImplementation((line) => { lines.push(String(line)); return true; });
      // The fold the state queues fails (its rename), so the text is on no disk yet; then its own entry fails too. The
      // next fold has room.
      faults.next = ["rename", "write"];
      disk.syncMs = 50;
      const killed = folder();
      try {
        const ratchet = save(d, "the new root key");
        const text = new Promise<void>((resolve, reject) => {
          const t = d.transaction("links", "readwrite");
          t.objectStore("links").put({ id: "other", text: "a text heard" });
          t.oncomplete = () => { cpSync(dir, killed, { recursive: true }); resolve(); };
          t.onabort = t.onerror = () => reject(t.error);
        });
        await Promise.all([ratchet, text]);
      } finally { faults.next = []; disk.syncMs = 0; errors.mockRestore(); }
      expect(lines).toEqual([expect.stringContaining("storage write failed: ENOSPC"), expect.stringContaining("storage write failed: ENOSPC")]);
      const again = await start(killed);
      expect(await read(again.d.transaction("links").objectStore("links").get("other"))).toEqual({ id: "other", text: "a text heard" });
    });

    it("a young snapshot is not written again: a command's close stays cheap", async () => {
      const dir = folder();
      const { store, d } = await start(dir);
      await save(d, "the old root key");
      await save(d, "the new root key");
      age(dir, HOUR - 60_000);
      d.close();
      await store.close();
      expect(onDisk(dir, "journal.bin")).toContain("the old root key");
    });

    it("an old snapshot is not written again for a journal with no ratchet in it", async () => {
      const dir = folder();
      const { store, d } = await start(dir);
      await tx(d, ["links"], (s) => { s.links.put({ id: "chat", label: "no ratchet here" }); });
      age(dir, HOUR);
      await tx(d, ["links"], (s) => { s.links.put({ id: "chat", label: "still none" }); });
      d.close();
      await store.close();
      expect(onDisk(dir, "journal.bin")).toContain("no ratchet here");
    });
  });

  it("moves a profile of format 1 with a journal after it (killed): the journal's overwrites and deletes reach rows.db and its indexes", async () => {
    const dir = folder();
    const old = await openPersistentIndexedDb(dir, { rowsOnDisk: () => false });
    opened.push(old);
    const d = await db(old.factory);
    for (let i = 0; i < 12; i++) await tx(d, ["messages"], (s) => { s.messages.put(message(i)); });
    await old.compact();
    await tx(d, ["messages"], (s) => { s.messages.put({ ...message(3), linkId: "chat-0", text: "edited" }); s.messages.delete(["chat-1", "m001"]); s.messages.put(message(40)); });
    const expected = await all(old.factory);
    const crashed = copyOf(dir);
    expect(snapshotOf(crashed).format).toBe(1);

    const store = await openPersistentIndexedDb(crashed);
    opened.push(store);
    expect(store.recovered).toBe(true);
    expect(await all(store.factory)).toEqual(expected);
    const byLink = (await db(store.factory)).transaction("messages").objectStore("messages").index("byLink");
    expect((await read(byLink.getAll("chat-1"))).map((m) => (m as { id: string }).id)).toEqual(["m004", "m007", "m010", "m040"]);
    expect(snapshotOf(crashed).format).toBe(3);
    expect(await entryCount(crashed)).toBe(expected.length);
    expect(await entryCount(crashed, "byLink")).toBe(expected.length);
  });

  it("moves a large profile of format 1 to rows.db holding less memory than the same profile opened in memory", async () => {
    setFlagsFromString("--expose-gc");
    const gc = runInNewContext("gc") as () => void;
    const count = 20_000;
    const dir = folder();
    // As a v1.2.3 daemon leaves it: every message inline, in key order, with the engine's two message indexes.
    const records = Array.from({ length: count }, (_, i) => message(i)).sort((a, b) => (a.linkId === b.linkId ? (a.id < b.id ? -1 : 1) : a.linkId < b.linkId ? -1 : 1)).map((m) => [[m.linkId, m.id], m]);
    writeFileSync(join(dir, "snapshot.bin"), serialize({ format: 1, databases: [{ name: "ghostly", version: 1, stores: [
      { name: "messages", keyPath: ["linkId", "id"], autoIncrement: false, keyGenerator: null, records,
        indexes: [{ name: "byLink", keyPath: "linkId", multiEntry: false, unique: false }, { name: "byLinkTime", keyPath: ["linkId", "timestamp"], multiEntry: false, unique: false }] },
      { name: "settings", keyPath: null, autoIncrement: false, keyGenerator: null, indexes: [], records: [] },
      { name: "log", keyPath: null, autoIncrement: true, keyGenerator: 1, indexes: [], records: [] },
    ] }] }));
    records.length = 0;
    const inMemory = copyOf(dir);

    // The heap in use while the store opens, after a collection, every so many rows written or index entries made.
    const probe = await openPersistentIndexedDb(folder());
    (await db(probe.factory)).close();
    const indexProto = Object.getPrototypeOf((probe.factory as unknown as { _databases: Map<string, { rawObjectStores: Map<string, { rawIndexes: Map<string, object> }> }> })._databases.get("ghostly")!.rawObjectStores.get("messages")!.rawIndexes.get("byLink")!) as { storeRecord(...args: unknown[]): unknown };
    await probe.close();
    const peakOf = async (open: () => Promise<PersistentIndexedDb>) => {
      // What earlier tests left to their timers goes first (freed during the open, it hid the open's own): until the heap
      // holds still.
      let base = Infinity;
      for (let tries = 0; tries < 30; tries++) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        gc();
        const now = process.memoryUsage().heapUsed;
        if (base - now < 512 * 1024) { base = Math.min(base, now); break; }
        base = now;
      }
      let peak = 0, calls = 0;
      const sample = () => { if (++calls % 2000 === 0) { gc(); peak = Math.max(peak, process.memoryUsage().heapUsed - base); } };
      const { storeRecord } = indexProto, { row } = TreeFile.prototype;
      indexProto.storeRecord = function (this: unknown, ...args: unknown[]) { sample(); return storeRecord.apply(this, args); };
      TreeFile.prototype.row = function (this: TreeFile, ...args: Parameters<TreeFile["row"]>) { sample(); return row.apply(this, args); };
      try {
        const store = await open();
        gc();
        peak = Math.max(peak, process.memoryUsage().heapUsed - base);
        expect(await read((await db(store.factory)).transaction("messages").objectStore("messages").count())).toBe(count);
        await store.close();
      } finally { indexProto.storeRecord = storeRecord; TreeFile.prototype.row = row; }
      return peak;
    };
    const held = await peakOf(() => openPersistentIndexedDb(inMemory, { rowsOnDisk: () => false }));
    const moved = await peakOf(() => openPersistentIndexedDb(dir));
    expect(snapshotOf(dir).format).toBe(3);
    expect(await entryCount(dir)).toBe(count);
    expect(await entryCount(dir, "byLinkTime")).toBe(count);
    // The released layout holds the store's trees; the move holds no more than the snapshot read back, let go of as it goes.
    expect(moved).toBeLessThan(held * 0.75);
  }, 120_000);

  it("moves a profile of format 2 (values in rows, keys in the snapshot) to rows.db's trees, and drops the rows", async () => {
    const dir = folder();
    const value = { linkId: "a", id: "1", text: "from format 2" };
    const { DatabaseSync } = await import("node:sqlite");
    const file = new DatabaseSync(join(dir, "rows.db"));
    file.exec("CREATE TABLE rows (id INTEGER PRIMARY KEY, value BLOB NOT NULL)");
    file.prepare("INSERT INTO rows (id, value) VALUES (1, ?)").run(serialize(value));
    file.close();
    writeFileSync(join(dir, "snapshot.bin"), serialize({ format: 2, databases: [{ name: "ghostly", version: 1, stores: [
      { name: "messages", keyPath: ["linkId", "id"], autoIncrement: false, keyGenerator: null, indexes: [{ name: "byLink", keyPath: "linkId", multiEntry: false, unique: false }], records: [],
        rows: { keys: [["a", "1"]], ids: [1], inline: [], indexes: { byLink: [["a", 0]] } } },
      { name: "settings", keyPath: null, autoIncrement: false, keyGenerator: null, indexes: [], records: [] },
      { name: "log", keyPath: null, autoIncrement: true, keyGenerator: 1, indexes: [], records: [] },
    ] }] }));
    const store = await openPersistentIndexedDb(dir);
    opened.push(store);
    expect(await all(store.factory)).toEqual([value]);
    expect(snapshotOf(dir).format).toBe(3);
    expect(await entryCount(dir, "byLink")).toBe(1);
    const check = new DatabaseSync(join(dir, "rows.db"));
    try { expect(check.prepare("SELECT name FROM sqlite_master WHERE name = 'rows'").get()).toBeUndefined(); } finally { check.close(); }
  });

  it("refuses a snapshot that names rows.db when it is gone, instead of opening a profile with no messages, every time", async () => {
    const dir = folder();
    const store = await openPersistentIndexedDb(dir);
    await tx(await db(store.factory), ["messages"], (s) => { s.messages.put(message(1)); });
    await store.compact();
    await store.close();
    for (const file of ["rows.db", "rows.db-wal", "rows.db-shm"]) rmSync(join(dir, file), { force: true });
    await expect(openPersistentIndexedDb(dir)).rejects.toThrow(/missing rows\.db/);
    // Again: the open that failed left no empty rows.db for the next one to read as no messages.
    await expect(openPersistentIndexedDb(dir)).rejects.toThrow(/missing rows\.db/);
    // An empty one (as a half-failed attempt would leave): the same.
    writeFileSync(join(dir, "rows.db"), "");
    await expect(openPersistentIndexedDb(dir)).rejects.toThrow(/missing rows\.db/);
  });

  it("records messagesSqlite in snapshot.bin once delegated and refuses an unmigrated replacement messageStore", async () => {
    const dir = folder();
    const sqlitePath = join(dir, "messages.sqlite");
    const msgStore = await openSqliteMessageStore(sqlitePath);
    msgStore.putMessage({ linkId: "chat-1", id: "m1", text: "stored in sqlite", sender: "peer", timestamp: 100, via: "datalink" });
    msgStore.markMigratedFromLegacy();
    msgStore.sync();

    const first = await openPersistentIndexedDb(dir, { messageStore: msgStore });
    await db(first.factory).then((d) => d.close());
    await first.compact();
    await first.close();
    expect((deserialize(readFileSync(join(dir, "snapshot.bin"))) as { messagesSqlite?: boolean }).messagesSqlite).toBe(true);

    // Replacing messages.sqlite with a brand-new unmigrated SqliteMessageStore is refused by openPersistentIndexedDb too.
    rmSync(sqlitePath, { force: true });
    const replacement = await openSqliteMessageStore(sqlitePath);
    try {
      await expect(openPersistentIndexedDb(dir, { messageStore: replacement })).rejects.toThrow(/missing messages\.sqlite/);
    } finally {
      replacement.close();
    }
  });

  it("restores every index of a store kept on disk, cursors both ways", async () => {
    const dir = folder();
    const first = await openPersistentIndexedDb(dir);
    (await db(first.factory)).close();
    const d = await upgrade(first.factory, 2, (u) => { const m = u.objectStore("messages"); m.createIndex("byLinkTime", ["linkId", "timestamp"]); m.createIndex("byCard", "card.kind"); });
    for (let i = 0; i < 30; i++) await tx(d, ["messages"], (s) => { s.messages.put(message(29 - i)); });
    d.close();
    await first.compact();
    await first.close();

    const store = await openPersistentIndexedDb(dir);
    opened.push(store);
    const reopened = await upgrade(store.factory, 2, () => {});
    const messages = reopened.transaction("messages").objectStore("messages");
    const newest = await new Promise<string[]>((resolve, reject) => {
      const ids: string[] = [];
      const request = messages.index("byLinkTime").openCursor(IDBKeyRange.bound(["chat-2", 0], ["chat-2", Infinity]), "prev");
      request.onsuccess = () => { const cursor = request.result; if (!cursor || ids.length === 3) return resolve(ids); ids.push((cursor.value as { id: string }).id); cursor.continue(); };
      request.onerror = () => reject(request.error);
    });
    expect(newest).toEqual(["m029", "m026", "m023"]);
    expect((await read(messages.index("byCard").getAll("task"))).map((m) => (m as { id: string }).id)).toEqual(["m000", "m012", "m024", "m004", "m016", "m028", "m008", "m020"]);
    expect(await read(messages.index("byLink").count("chat-0"))).toBe(10);
  });
});

describe("peekStores", () => {
  it("reads inline stores from the files of a store another holds: the snapshot, then the journal's puts, deletes and clears", async () => {
    const dir = folder();
    const store = await openPersistentIndexedDb(dir);
    opened.push(store);
    const d = await db(store.factory);
    await tx(d, ["settings", "messages"], (s) => { s.settings.put({ publicKey: "first" }, "profileDid"); s.settings.put(1, "gone"); s.messages.put({ linkId: "a", id: "1" }); });
    await store.compact();
    // After the snapshot: in the journal only, with the store still open.
    await tx(d, ["settings"], (s) => { s.settings.put(2, "later"); s.settings.delete("gone"); });
    const seen = peekStores(dir, "ghostly", ["settings", "messages", "none"]);
    expect(Object.fromEntries(seen.get("settings")!)).toEqual({ profileDid: { publicKey: "first" }, later: 2 });
    expect(seen.get("messages")!.size, "a store kept in rows.db is not read").toBe(0);
    expect(seen.get("none")!.size).toBe(0);
    expect(peekStores(dir, "other", ["settings"]).get("settings")!.size).toBe(0);

    await tx(d, ["settings"], (s) => { s.settings.clear(); s.settings.put(3, "after"); });
    expect(Object.fromEntries(peekStores(dir, "ghostly", ["settings"]).get("settings")!)).toEqual({ after: 3 });
    // A journal that follows another snapshot (a fold between the two reads) is not read over this one.
    const stale = readFileSync(join(dir, "journal.bin"));
    await tx(d, ["settings"], (s) => { s.settings.put(4, "after"); });
    await store.compact();
    writeFileSync(join(dir, "journal.bin"), stale);
    expect(Object.fromEntries(peekStores(dir, "ghostly", ["settings"]).get("settings")!)).toEqual({ after: 4 });
    expect(peekStores(folder(), "ghostly", ["settings"]).get("settings")!.size, "no store yet").toBe(0);
  });

  it("a fold between the snapshot's read and the journal's (new snapshot renamed in, journal removed) loses nothing", async () => {
    const dir = folder();
    const store = await openPersistentIndexedDb(dir);
    opened.push(store);
    const d = await db(store.factory);
    await tx(d, ["settings"], (s) => { s.settings.put("old", "kept"); });
    await store.compact();
    // Only in the journal: what the fold below moves into the next snapshot.
    await tx(d, ["settings"], (s) => { s.settings.put({ publicKey: "recent" }, "profileDid"); });
    const snapshotPath = join(dir, "snapshot.bin"), journalPath = join(dir, "journal.bin");
    const before = { snapshot: readFileSync(snapshotPath), journal: readFileSync(journalPath) };
    await store.compact();
    const folded = readFileSync(snapshotPath);
    // The files as they were before the fold, and the fold done by the daemon right between the peek's two reads.
    writeFileSync(snapshotPath, before.snapshot);
    writeFileSync(journalPath, before.journal);
    let journalReads = 0;
    reads.before = (path) => {
      if (path !== journalPath || journalReads++) return;
      writeFileSync(`${snapshotPath}.tmp`, folded);
      renameSync(`${snapshotPath}.tmp`, snapshotPath);
      rmSync(journalPath, { force: true });
    };
    expect(Object.fromEntries(peekStores(dir, "ghostly", ["settings"]).get("settings")!)).toEqual({ kept: "old", profileDid: { publicKey: "recent" } });
    expect(journalReads, "read again after the fold").toBe(2);
  });
});
