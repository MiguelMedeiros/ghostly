// covers: files.large.offer, files.large.limits
import { describe, expect, it } from "vitest";
import { ChatFiles, FILE_LIMITS, transferEnded, type ChatFilesHost, type FileTransferRecord, type IncomingTarget, type OfferDecision, type TransferState } from "../src/chatFiles";

/**
 * Inside one chat, each offer and each received file that ended read every file the chat ever had (the offers waiting
 * for an answer, the unfinished ones, the ones arriving, the next one to start, the bytes taken without asking): about
 * 10 ms an offer at 100,000 files. ChatFiles now reads the files not ended, and keeps the bytes of the ended ones taken
 * without asking as they change. What it decides must stay what the old reading of every file decided.
 */

interface Entry { record: FileTransferRecord; in?: { starting?: boolean } }
interface Inside {
  entries: Map<string, Entry>;
  unended: Set<Entry>;
  opening?: Map<unknown, Entry>;
  waitingOffers(): number;
  unfinishedIncoming(): number;
  activeIncoming(except: unknown): number;
  startNext(): void;
  startIncoming(entry: Entry): void;
}
const inside = (files: ChatFiles) => files as unknown as Inside;

/** The old readings, over every file the chat ever had, put in place of the new ones. */
function readEveryFile(files: ChatFiles): ChatFiles {
  const f = inside(files), all = () => [...f.entries.values()];
  const old = {
    waitingOffers: () => all().filter((e) => e.record.direction === "in" && e.record.state === "asking").length,
    unfinishedIncoming: () => all().filter((e) => e.record.direction === "in" && !transferEnded(e.record)).length,
    activeIncoming: (except: unknown) => all().filter((e) => e !== except && e.record.direction === "in" && (e.record.state === "active" || e.record.state === "verifying" || e.in?.starting)).length,
    startNext: () => {
      for (const entry of f.entries.values()) {
        if (entry.record.direction !== "in" || entry.record.state !== "queued" || entry.in!.starting) continue;
        if (f.activeIncoming(entry) >= FILE_LIMITS.maxActiveIncoming) return;
        f.startIncoming(entry);
      }
    },
    takenUnasked: () => all().map((e) => e.record).filter((r) => r.direction === "in" && !r.consented && r.state !== "asking" && !["failed", "declined", "cancelled"].includes(r.state))
      .reduce((sum, r) => sum + r.file.size, 0),
  };
  Object.assign(files, old);
  return files;
}

/** Small deterministic generator: a failing seed runs the same course again. */
function random(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (n: number) => Math.floor(next() * n);
  return { next, int, pick: <T>(items: readonly T[]): T => items[int(items.length)] };
}

const STATES: TransferState[] = ["queued", "offered", "asking", "active", "paused", "verifying", "done", "failed", "declined", "cancelled"];
const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
const info = (id: string, size: number) => ({ id, name: `${id}.bin`, mime: "application/octet-stream", size, timestamp: 1 });
const target = (verified = true): IncomingTarget => ({ offset: 0, append: async () => {}, flush: async () => {}, verify: async () => verified, discard: async () => {} });

/** A chat run by a seed; with `old`, it reads every file as before. What it says and keeps goes to `log`. */
function course(seed: number, old: boolean) {
  const rnd = random(seed);
  let clock = 1_700_000_000_000;
  const log: unknown[] = [];
  /** Targets still being opened: a step opens the oldest, or fails it. */
  const opening: { resolve: (t: IncomingTarget) => void; reject: (e: Error) => void }[] = [];
  const host: ChatFilesHost = {
    send: (frame) => { log.push(["send", frame]); return true; },
    decide: async (): Promise<OfferDecision> => rnd.pick<OfferDecision>(["accept", "accept", "accept", "ask", { refuse: "no-room" }]),
    openTarget: (record) => {
      log.push(["open", record.id]);
      if (rnd.next() < 0.5) return rnd.next() < 0.1 ? Promise.reject(new Error("disk full")) : Promise.resolve(target(rnd.next() < 0.7));
      return new Promise<IncomingTarget>((resolve, reject) => opening.push({ resolve, reject }));
    },
    openSource: async (record) => ({ read: async (offset, length) => new Uint8Array(Math.max(0, Math.min(length, record.file.size - offset))), digest: async () => "A".repeat(43) }),
    changed: (record, transferred, progress) => { log.push(["changed", record, transferred, progress]); },
    now: () => clock,
    elapsed: () => clock,
  };
  const files = new ChatFiles(host);
  if (old) readEveryFile(files);
  const ids = { in: [] as string[], out: [] as string[] };
  const newId = () => `u${seed}x${ids.in.length + ids.out.length}`.padEnd(10, "0");

  // What a profile brings from before: records in every state, both ways, taken with and without asking.
  const restored: FileTransferRecord[] = [];
  for (let i = 0; i < 40; i++) {
    const direction = rnd.next() < 0.7 ? "in" : "out", id = newId(), size = rnd.int(300_000);
    ids[direction].push(id);
    restored.push({ id, direction, file: info(id, size), state: rnd.pick(STATES), confirmed: rnd.int(size + 1), since: clock - rnd.int(FILE_LIMITS.offerTtlMs * 2),
      ...(rnd.next() < 0.4 && { consented: true }), ...(rnd.next() < 0.6 && { agreed: true }), ...(rnd.next() < 0.4 && { abortedBySender: true }),
      ...(rnd.next() < 0.3 && { pausedBy: rnd.pick(["me", "peer"] as const) }) });
  }
  files.restore(restored);

  const sizeOf = (direction: "in" | "out", id: string) => files.get(direction, id)?.file.size ?? rnd.int(300_000);
  const offerIn = (id: string, size: number) => files.handle({ t: "pf-offer", id, name: `${id}.bin`, mime: "application/octet-stream", size, ts: 1, ...(rnd.next() < 0.1 && { paused: true }) });
  const steps: (() => unknown)[] = [
    () => files.attach(),
    () => files.detach(),
    () => { const id = newId(); ids.in.push(id); return offerIn(id, rnd.int(300_000)); },
    () => { const id = newId(); ids.in.push(id); return offerIn(id, rnd.int(300_000)); },
    // Offered again: taken again, refused, or picked up where it stands.
    () => { const id = rnd.pick(ids.in); return id && offerIn(id, sizeOf("in", id)); },
    () => { const id = rnd.pick(ids.in); const at = files.get("in", id)?.confirmed ?? 0; return id && files.handle({ t: "pf-data", id, offset: at, data: new Uint8Array(Math.max(1, Math.min(FILE_LIMITS.chunkBytes, sizeOf("in", id) - at))) }); },
    () => { const id = rnd.pick(ids.in); return id && files.handle({ t: "pf-sum", id, size: sizeOf("in", id), digest: "A".repeat(43) }); },
    () => { const id = rnd.pick(ids.in); return id && files.handle({ t: "pf-abort", id }); },
    () => { const pending = opening.shift(); if (pending) { if (rnd.next() < 0.15) pending.reject(new Error("disk full")); else pending.resolve(target(rnd.next() < 0.7)); } },
    () => { const pending = opening.shift(); if (pending) pending.resolve(target()); },
    () => { const id = newId(); ids.out.push(id); files.offer(info(id, rnd.int(300_000))); },
    () => { const id = rnd.pick(ids.out); return id && files.handle({ t: "pf-accept", id, offset: rnd.int(sizeOf("out", id) + 1) }); },
    () => { const id = rnd.pick(ids.out); return id && files.handle({ t: "pf-done", id }); },
    () => { const id = rnd.pick(ids.in); if (id) files.accept(id); },
    () => { const id = rnd.pick(ids.in); if (id) files.decline(id); },
    () => { const id = rnd.pick(ids.in); if (id) files.refuse(id, "invalid"); },
    () => { const id = rnd.pick(ids.in); if (id) files.request(id); },
    () => { const id = rnd.pick(ids.in); if (id) files.pause("in", id); },
    () => { const id = rnd.pick(ids.in); if (id) files.resume("in", id); },
    () => { const id = rnd.pick(ids.in); if (id) files.cancel("in", id); },
    () => { const direction = rnd.pick(["in", "out"] as const), id = rnd.pick(ids[direction]); if (id) files.forget(direction, id); },
    () => { clock += rnd.pick([1000, FILE_LIMITS.offerTtlMs + 1]); files.sweep(); },
  ];
  const step = () => {
    try { return rnd.pick(steps)(); } catch { return undefined; }
  };
  return { files, step, rnd, log };
}

function readings(files: ChatFiles) {
  const f = inside(files);
  return { waiting: f.waitingOffers(), unfinished: f.unfinishedIncoming(), arriving: f.activeIncoming(undefined), taken: files.takenUnasked(), records: files.records() };
}

describe("ChatFiles reads the files not ended on each offer and each end", () => {
  it.each([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])("decides as a reading of every file would, step after step (seed %i)", async (seed) => {
    const now = course(seed, false), before = course(seed, true);
    let ended = 0, checked = 0;
    const under: unknown[] = [];
    const same = () => {
      expect(readings(now.files)).toEqual(readings(before.files));
      // Every frame, every file opened (the next one to start), every record kept, in the same order.
      expect(now.log.slice(checked)).toEqual(before.log.slice(checked));
      expect(now.log.length).toBe(before.log.length);
      checked = now.log.length;
    };
    same();
    for (let i = 0; i < 400; i++) {
      under.push(now.step(), before.step());
      same();
      const wait = now.rnd.next();
      expect(before.rnd.next()).toBe(wait);
      if (wait < 0.3) continue;
      // What a step started goes on, but for what waits on a target still being opened (a later step opens it).
      const running = under.splice(0).map((step) => Promise.resolve(step).catch(() => {}));
      await Promise.race([Promise.all(running), (async () => { for (let k = 0; k < 5; k++) await flush(); })()]);
      await flush();
      same();
      ended = Math.max(ended, now.files.records().filter(transferEnded).length);
    }
    now.files.detach(); before.files.detach();
    // The course went through files ending, and files opened to arrive.
    expect(ended).toBeGreaterThan(10);
    expect(now.log.filter((e) => (e as unknown[])[0] === "open").length).toBeGreaterThan(10);
  }, 30_000);

  it("starts the files waiting their turn in the order they came, one taken again first", async () => {
    const pending = new Map<string, (t: IncomingTarget) => void>();
    const opened: string[] = [];
    const files = new ChatFiles({
      send: () => true,
      decide: async () => "accept",
      openTarget: (record) => { opened.push(record.id); return new Promise<IncomingTarget>((resolve) => pending.set(record.id, resolve)); },
      openSource: async () => { throw new Error("not sending"); },
      changed: () => {},
    });
    const record = (id: string, state: TransferState): FileTransferRecord => ({ id, direction: "in", file: info(id, 1000), state, confirmed: 0, since: Date.now(), agreed: true, consented: true });
    // Ended before, it is first among the chat's files: offered again, it comes back after the others in `unended`.
    files.restore([record("takenAgain", "failed"), record("queued01", "queued"), record("queued02", "queued"), record("queued03", "queued"), record("queued04", "queued")]);
    files.attach();
    expect(opened).toEqual(["queued01", "queued02", "queued03"]);
    await files.handle({ t: "pf-offer", id: "takenAgain", name: "takenAgain.bin", mime: "application/octet-stream", size: 1000, ts: 1 });
    expect(files.get("in", "takenAgain")?.state).toBe("queued");
    pending.get("queued01")!(target());
    await flush();
    expect(files.get("in", "queued01")?.state).toBe("active");
    // Cancelled while its target is still being opened, it holds its turn until that settles.
    files.cancel("in", "queued02");
    expect(opened).toEqual(["queued01", "queued02", "queued03"]);
    pending.get("queued02")!(target());
    await flush();
    expect(opened).toEqual(["queued01", "queued02", "queued03", "takenAgain"]);
    files.cancel("in", "queued01");
    expect(opened).toEqual(["queued01", "queued02", "queued03", "takenAgain", "queued04"]);
    files.detach();
  });

  it("keeps the bytes taken without asking as files are restored, end, come back and are forgotten", async () => {
    const files = new ChatFiles({
      send: () => true,
      decide: async () => "accept",
      openTarget: async () => target(),
      openSource: async () => { throw new Error("not sending"); },
      changed: () => {},
    });
    const done = (id: string, size: number, more: Partial<FileTransferRecord> = {}): FileTransferRecord => ({ id, direction: "in", file: info(id, size), state: "done", confirmed: size, since: Date.now(), agreed: true, ...more });
    files.restore([done("keptOne01", 100), done("keptTwo02", 20), done("asked0003", 5000, { consented: true }), done("failed004", 300, { state: "failed" }), { ...done("sent00005", 7000), direction: "out" }]);
    expect(files.takenUnasked()).toBe(120);
    // Restored again (another profile's copy read later): what it counts now replaces what it counted.
    files.restore([done("keptTwo02", 20, { consented: true }), done("failed004", 300, { state: "done" })]);
    expect(files.takenUnasked()).toBe(400);
    files.forget("in", "keptOne01");
    expect(files.takenUnasked()).toBe(300);
    files.forget("in", "keptOne01");
    expect(files.takenUnasked()).toBe(300);
    // Failed, and agreed: offered again it is taken again, and counts while it arrives.
    files.restore([done("failed004", 300, { state: "failed" })]);
    expect(files.takenUnasked()).toBe(0);
    files.attach();
    await files.handle({ t: "pf-offer", id: "failed004", name: "failed004.bin", mime: "application/octet-stream", size: 300, ts: 1 });
    await flush();
    expect(files.get("in", "failed004")?.state).toBe("active");
    expect(files.takenUnasked()).toBe(300);
    files.cancel("in", "failed004");
    expect(files.takenUnasked()).toBe(0);
    files.forget("in", "failed004");
    files.forget("in", "keptTwo02");
    files.forget("in", "asked0003");
    expect(files.takenUnasked()).toBe(0);
    files.detach();
  });
});

/** Counts the files read through a map or a set of the chat. */
function counting(collection: Map<unknown, unknown> | Set<unknown>): { read: number } {
  const counter = { read: 0 }, methods = collection as unknown as Record<PropertyKey, () => Iterable<unknown>>;
  for (const name of ["values", "entries", Symbol.iterator] as const) {
    const original = methods[name].bind(collection);
    methods[name] = function* () { for (const item of original()) { counter.read++; yield item; } };
  }
  return counter;
}

/** Files read by one offer taken here (weighed as FileDesk does) and by its end, with `finished` files behind it. */
async function readsPerOffer(finished: number): Promise<{ offer: number; end: number }> {
  const files: ChatFiles = new ChatFiles({
    send: () => true,
    // FileDesk weighs each offer against what this contact sent that was taken without asking.
    decide: async (): Promise<OfferDecision> => (files.takenUnasked() < FILE_LIMITS.autoAcceptBytesPerPeer ? "accept" : "ask"),
    openTarget: async () => target(),
    openSource: async () => { throw new Error("not sending"); },
    changed: () => {},
  });
  const f = inside(files) as unknown as Record<string, Map<unknown, unknown> | Set<unknown> | undefined>;
  const counters = ["entries", "unended", "opening"].map((name) => counting(f[name] ??= new Map()));
  const read = () => counters.reduce((sum, c) => sum + c.read, 0);
  const old: FileTransferRecord[] = [];
  for (let i = 0; i < finished; i++) {
    const id = `old${String(i).padStart(7, "0")}`;
    old.push({ id, direction: i % 2 ? "out" : "in", file: info(id, 1000), state: i % 5 ? "done" : "cancelled", confirmed: 1000, since: 1, agreed: true });
  }
  files.restore(old);
  files.attach();
  await flush();
  const reads: number[] = [];
  // Five at once: three arrive, two wait their turn, and go as the others end (`startNext`).
  for (let i = 0; i < 5; i++) {
    const id = `new${String(i).padStart(7, "0")}`;
    const start = read();
    await files.handle({ t: "pf-offer", id, name: `${id}.bin`, mime: "application/octet-stream", size: 1000, ts: 1 });
    await flush();
    expect(files.get("in", id)?.state).toBe(i < FILE_LIMITS.maxActiveIncoming ? "active" : "queued");
    reads.push(read() - start);
  }
  const ends: number[] = [];
  for (let i = 0; i < 5; i++) {
    const start = read();
    files.cancel("in", `new${String(i).padStart(7, "0")}`);
    await flush();
    ends.push(read() - start);
  }
  expect(files.records().filter((r) => r.id.startsWith("new")).map((r) => r.state)).toEqual(Array(5).fill("cancelled"));
  files.detach();
  return { offer: Math.max(...reads), end: Math.max(...ends) };
}

describe("an offer and an end inside a chat with many files behind it", () => {
  it("read the files not ended, not every file the chat ever had", async () => {
    const few = await readsPerOffer(100), many = await readsPerOffer(5000);
    // As many files read with 5,000 finished files behind as with 100: what is under way, a few files at most.
    expect(many).toEqual(few);
    expect(many.offer).toBeLessThan(60);
    expect(many.end).toBeLessThan(60);
  }, 30_000);
});

/**
 * Each session opened (a switch of path, a reconnect) and each hour of one swept every file the chat ever had for the
 * offers whose time ran out: about 5 ms each at 100,000 files. It reads the files not ended, the only ones it ends.
 */
it("sweeps the files not ended for offers whose time ran out, not every file the chat ever had", () => {
  let clock = 1_700_000_000_000;
  const sent: unknown[] = [];
  const files = new ChatFiles({
    send: (frame) => { sent.push(frame); return true; },
    decide: async () => "accept",
    openTarget: async () => target(),
    openSource: async () => { throw new Error("not sending"); },
    changed: () => {},
    now: () => clock,
  });
  const record = (id: string, direction: "in" | "out", state: TransferState, since = clock): FileTransferRecord =>
    ({ id: id.padEnd(10, "0"), direction, file: info(id.padEnd(10, "0"), 1000), state, confirmed: state === "done" ? 1000 : 0, since });
  const old = clock - FILE_LIMITS.offerTtlMs - 1, ended = ["done", "failed", "declined", "cancelled"] as const;
  const restored: FileTransferRecord[] = [];
  for (let i = 0; i < 2000; i++) restored.push(record(`d${String(i).padStart(9, "0")}`, i % 2 ? "in" : "out", ended[i % 4]!));
  restored.push(record("asked", "in", "asking", old), record("offered", "out", "offered", old), record("fresh", "out", "offered"));
  files.restore(restored);
  const entries = inside(files).entries;
  let walked = 0;
  const values = entries.values.bind(entries);
  entries.values = () => { walked++; return values(); };

  files.attach();
  clock += 1000;
  files.sweep();
  expect(walked).toBe(0);
  // The two whose time ran out end, there too; the one offered just now and the files that ended stay as they were.
  expect(files.get("in", "asked".padEnd(10, "0"))).toMatchObject({ state: "failed", error: "The offer expired" });
  expect(files.get("out", "offered".padEnd(10, "0"))).toMatchObject({ state: "failed", error: "Not accepted in time" });
  expect(files.get("out", "fresh".padEnd(10, "0"))?.state).toBe("offered");
  expect(sent).toEqual(expect.arrayContaining([{ t: "pf-refuse", id: "asked".padEnd(10, "0"), why: "expired" }, { t: "pf-abort", id: "offered".padEnd(10, "0") }]));
  expect(files.records().filter((r) => r.id.startsWith("d")).map((r) => r.state)).toEqual(restored.slice(0, 2000).map((r) => r.state));
  files.detach();
});
