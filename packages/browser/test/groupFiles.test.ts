import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GROUP_FILE_LIMITS, fileMessageText, groupFileFallback, type GroupFileMeta } from "@ghostly/core";
import { CommunityWorld, RELAY_NETWORK, type NetworkModel, type Peer } from "./communityWorld";
import { groupFileId, type GroupFileStore, type GroupFileWriter } from "../src/engine/groupFiles";
import type { StoredFile } from "../src/shared/idb";
import { waitingGroupFile } from "../src/shared/storedFiles";
import type { FileTransferView } from "../src/shared/types";
vi.mock("../../core/src/identity", async importOriginal => (await import("../../core/test/support/verifyOnce")).verifyOnce(await importOriginal()));
// covers: groups.files, groups.files.wire

/**
 * Files in groups on headless engines (WISP 503 · Group Files): a file announced in a group reaches every member's
 * device from whoever holds it, over files/3 on their edges, checked against the author's digest. Each peer keeps its
 * files in memory; the world carries the edges' files/3 frames as it carries the group's.
 */

const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("base64url");
const concat = (parts: Uint8Array[]) => { const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0)); let at = 0; for (const p of parts) { out.set(p, at); at += p.length; } return out; };
const pattern = (size: number, seed = 1) => { const out = new Uint8Array(size); for (let i = 0; i < size; i++) out[i] = (i * 31 + seed * 7 + (i >>> 11)) & 0xff; return out; };

/** A device's files store and file storage, in memory. */
class MemoryFiles implements GroupFileStore {
  readonly records = new Map<string, StoredFile>();
  readonly bytes = new Map<string, Uint8Array>();
  /** Its copies went bad: what it serves is not what it stored. */
  corrupt = false;
  async list(groupId: string) { return [...this.records.values()].filter(r => r.linkId === `group:${groupId}`).map(r => ({ ...r })); }
  async groups() { return [...new Set([...this.records.values()].filter(r => r.linkId.startsWith("group:")).map(r => r.linkId.slice("group:".length)))]; }
  async get(id: string) { const record = this.records.get(id); return record && { ...record }; }
  async put(file: StoredFile) { this.records.set(file.id, { ...file }); }
  async patch(id: string, fields: Pick<StoredFile, "transfer" | "group">) { const record = this.records.get(id); if (record) this.records.set(id, { ...record, ...fields }); }
  async remove(id: string) { this.records.delete(id); this.bytes.delete(id); }
  async write(id: string, resume = false): Promise<GroupFileWriter> {
    const before = resume ? this.bytes.get(id) : undefined;
    const parts: Uint8Array[] = before ? [before] : [];
    this.bytes.delete(id);
    const keep = () => this.bytes.set(id, concat(parts));
    return {
      offset: before?.length ?? 0,
      append: async bytes => { parts.push(bytes.slice()); },
      flush: async () => { keep(); },
      digest: async () => { keep(); return sha(this.bytes.get(id)!); },
      close: async () => { keep(); },
      discard: async () => { parts.length = 0; this.bytes.delete(id); },
    };
  }
  async read(file: StoredFile, offset: number, length: number) {
    const bytes = this.bytes.get(file.id);
    if (!bytes) throw new Error("The file is gone");
    const part = bytes.slice(offset, offset + length);
    if (this.corrupt && offset === 0 && part.length) part[0] ^= 0xff;
    return part;
  }
  /** The room left for files, or null when it does not say. */
  roomLeft: number | null = null;
  async room() { return this.roomLeft; }
}

/** `brief`: views that go in the next state the engine sends, and then away (as the engine's `dropBriefViews`, `sent`). */
interface Files {
  store: MemoryFiles; transfers: Map<string, FileTransferView>; brief: Map<string, FileTransferView>; settings: { autoDownloads: boolean; serveFiles: boolean };
  /** Bytes still to come of the files its 1:1 chats took (`FileDesk.chatsComing`). */
  chatsComing: number;
  /** What still came of the group files each time the desk said it changed (`GroupFilesHost.comingChanged`). */
  coming: number[];
}

/** Frames on the edges, as they went: who to whom, and the frame. */
type Seen = { from: string; to: string; frame: Record<string, unknown> }[];

const limits = GROUP_FILE_LIMITS as { -readonly [K in keyof typeof GROUP_FILE_LIMITS]: number };
const saved = { ...limits };
const elapsed = performance.now, wallClock = Date.now;
afterEach(() => { Object.assign(limits, saved); performance.now = elapsed; Date.now = wallClock; });

class FilesWorld {
  readonly world: CommunityWorld;
  readonly files = new Map<Peer, Files>();
  readonly seen: Seen = [];
  /** Holds files/3 frames on their way (a slow network) while it says so; `release` delivers them. */
  hold: ((from: Peer, to: Peer, frame: Record<string, unknown>) => boolean) | null = null;
  private held: { from: Peer; to: Peer; frame: Record<string, unknown> }[] = [];

  /** `network`: the relays' budget and polls, for a test whose edges come up as on public relays. */
  constructor(network: NetworkModel | null = null) {
    this.world = new CommunityWorld(undefined, network);
    // Time gone by, as every device's monotonic clock reads it: the world's, whatever a device's wall clock says (`clock`).
    performance.now = () => this.world.now;
    // And the time a transfer's round trips are read on (`ChatFiles`): on the real clock, a test process paused under load
    // between two steps (35 ms is enough) looked like a queue on the path, and a file then came at a slower pace.
    Date.now = () => this.world.now;
    this.world.drop = (from, to, frame) => {
      this.seen.push({ from: from.name, to: to.name, frame });
      if (!this.hold?.(from, to, frame)) return false;
      this.held.push({ from, to, frame });
      return true;
    };
  }

  release(groupId: string): void {
    this.hold = null;
    for (const { from, to, frame } of this.held.splice(0)) this.world.sendFiles(from, from.host.edges(groupId).get(this.key(to, groupId))!, frame);
  }

  /** `binary`: its edges agreed files/4, so what it serves goes as binary messages. */
  add(name: string, binary = false, staysOnline = false): Peer {
    const files: Files = { store: new MemoryFiles(), transfers: new Map(), brief: new Map(), settings: { autoDownloads: true, serveFiles: true }, chatsComing: 0, coming: [] };
    const brief = (id: string) => { const view = files.transfers.get(id); if (view) files.brief.set(id, view); };
    const peer = this.world.add(name, p => ({ groupFiles: { store: files.store, transfers: files.transfers, brief, settings: () => files.settings, sendFiles: (linkId, frame) => this.world.sendFiles(p, linkId, frame),
      chatsComing: () => files.chatsComing,
      comingChanged: () => files.coming.push(p.groups.files!.stillComing()),
      ...(binary && { sendData: (linkId: string, id: string, offset: number, data: Uint8Array) => this.world.sendData(p, linkId, id, offset, data) }) } }), { staysOnline });
    this.files.set(peer, files);
    return peer;
  }

  /** A private group of `names`, the first its admin, everyone's edges up. */
  async mesh(names: string[], binary = false): Promise<{ peers: Peer[]; id: string }> {
    const [admin, ...rest] = names.map(name => this.add(name, binary));
    const id = await admin.groups.create("Files", "mesh");
    const link = await admin.groups.enableLink(id);
    for (const p of rest) await p.groups.joinByLink(link);
    const peers = [admin, ...rest];
    await this.world.until(() => peers.every(p => this.world.view(p, id)?.members.length === peers.length && this.world.view(p, id)!.members.every(m => m.online)), 20 * 60_000, 1000);
    return { peers, id };
  }

  /**
   * A private group of `n` past 16 members on hubs (WISP 902 § Hubs): the peers at `hubs` stay online and become its
   * hubs, the others keep edges with them only. The first is its admin.
   */
  async onHubs(n: number, hubs: number[]): Promise<{ peers: Peer[]; id: string }> {
    const [admin, ...rest] = Array.from({ length: n }, (_, i) => this.add(`p${i}`, false, hubs.includes(i)));
    const id = await admin.groups.create("Files", "mesh");
    const link = await admin.groups.enableLink(id);
    for (const p of rest) {
      await p.groups.joinByLink(link);
      await this.world.until(() => this.world.member(p, id), 5 * 60_000, 500);
    }
    const peers = [admin, ...rest];
    await this.world.until(() => peers.every(p => !!this.world.view(p, id)?.hubs && this.world.view(p, id)!.members.length === n && this.world.view(p, id)!.members.every(m => m.online)), 10 * 60_000, 1000);
    return { peers, id };
  }

  key(peer: Peer, id: string): string { return this.world.view(peer, id)!.myKey!; }

  /**
   * A member's app starts again on what it kept: its new engine holds no transfer yet, and hears its edges' sessions
   * open, as an app's does.
   */
  async restart(peer: Peer): Promise<void> {
    this.files.get(peer)!.transfers.clear();
    this.files.get(peer)!.brief.clear();
    await this.world.restart(peer);
    for (const edge of peer.links.values()) edge.announced = false;
  }

  /** As the app's composer and the CLI do: the bytes kept under a local id with their digest, then the announcement. */
  async send(peer: Peer, groupId: string, bytes: Uint8Array, meta: Partial<GroupFileMeta> = {}, caption?: string): Promise<{ messageId: string; fileId: string; meta: GroupFileMeta }> {
    const { fileId, file } = await this.stage(peer, groupId, bytes, meta);
    const sent = await peer.groups.sendFile(groupId, caption ?? groupFileFallback(file), file, fileId);
    expect(sent.error).toBeNull();
    return { messageId: sent.messageId!, fileId, meta: file };
  }

  /** The bytes kept under a new local id with their digest, as before an announcement. */
  async stage(peer: Peer, groupId: string, bytes: Uint8Array, meta: Partial<GroupFileMeta> = {}): Promise<{ fileId: string; file: GroupFileMeta }> {
    const store = this.files.get(peer)!.store, fileId = groupFileId(groupId, "out"), d = sha(bytes);
    const file: GroupFileMeta = { name: "notes.bin", mime: "application/octet-stream", size: bytes.length, d, ...meta };
    store.bytes.set(fileId, bytes);
    await store.put({ id: fileId, linkId: `group:${groupId}`, direction: "out", digest: d, createdAt: this.world.now,
      metadata: { name: file.name, size: file.size, mime: file.mime, timestamp: this.world.now, voice: file.voice } });
    return { fileId, file };
  }

  /** The engine sent a state: the brief views it carried go. */
  sent(peer: Peer): void {
    const { transfers, brief } = this.files.get(peer)!;
    for (const [id, view] of brief) if (transfers.get(id) === view) transfers.delete(id);
    brief.clear();
  }

  /**
   * The file a member's history shows for a message, its transfer here (as its bubble reads it: one that shows none
   * and is not here waits for a Download, its record says), and the bytes it stored.
   */
  got(peer: Peer, groupId: string, messageId: string) {
    const message = peer.messages.find(m => m.linkId === `group:${groupId}` && m.id === messageId);
    const files = this.files.get(peer)!, id = message?.file?.id;
    const transfer = id ? files.transfers.get(id) ?? waitingGroupFile(files.store.records.get(id)) ?? undefined : undefined;
    return { message, transfer, bytes: id ? files.store.bytes.get(id) : undefined };
  }

  /** All here: its transfer says so, or (one that shows none, as after a start) its record. */
  done(peer: Peer, groupId: string, messageId: string): boolean {
    const { message, transfer } = this.got(peer, groupId, messageId);
    const record = message?.file && this.files.get(peer)!.store.records.get(message.file.id);
    return (transfer ?? record?.transfer)?.state === "done";
  }

  /** A frame one member's app sends another over their edge, as its app would. */
  say(from: Peer, to: Peer, groupId: string, frame: Record<string, unknown>): void {
    from.host.sendOnLink(from.host.edges(groupId).get(this.key(to, groupId))!, frame);
  }
}

describe("a file in a private group", { timeout: 120_000 }, () => {
  it("reaches both other members of a group of three, each copy checked against the author's digest", async () => {
    const t = new FilesWorld();
    const { peers: [alice, bob, carol], id } = await t.mesh(["alice", "bob", "carol"]);
    const bytes = pattern(300_000);
    const { messageId, fileId, meta } = await t.send(alice, id, bytes, { name: "report.pdf", mime: "application/pdf" });
    // Mine at once: held here, shown as the file, not as the line older apps show.
    expect(t.got(alice, id, messageId)).toMatchObject({ message: { file: { id: fileId, name: "report.pdf" }, text: fileMessageText(meta) }, transfer: { state: "done", direction: "out" } });
    await t.world.until(() => t.done(bob, id, messageId) && t.done(carol, id, messageId), 60_000);
    for (const member of [bob, carol]) {
      const got = t.got(member, id, messageId);
      expect(got.message).toMatchObject({ text: fileMessageText(meta), file: { name: "report.pdf", size: bytes.length, mime: "application/pdf" } });
      expect(got.message!.file!.id).toMatch(new RegExp(`^group-${id}-in-`));
      expect(sha(got.bytes!)).toBe(meta.d);
      expect(t.files.get(member)!.store.records.get(got.message!.file!.id)).toMatchObject({ transfer: { state: "done" }, group: { message: messageId, auto: true } });
    }
    // Asked of the author, its offers naming the message; no chat of the edge took a byte.
    expect(t.seen.filter(s => s.frame.t === "group-want").map(s => s.to).sort()).toEqual(["alice", "alice"]);
    expect(t.seen.filter(s => s.frame.t === "pf-offer").every(s => s.from === "alice" && s.frame.gm === messageId)).toBe(true);
  });

  it("the same bytes sent twice at once are two files: each message has its own copy, on its author's device and the members'", async () => {
    const t = new FilesWorld();
    const { peers: [alice, bob, carol], id } = await t.mesh(["alice", "bob", "carol"]);
    const bytes = pattern(120_000, 21);
    const [a, b] = await Promise.all([t.send(alice, id, bytes, { name: "a.bin" }), t.send(alice, id, bytes, { name: "b.bin" })]);
    // Each message shows the copy kept for it, held here: not one the author would have to fetch.
    for (const sent of [a, b]) expect(t.got(alice, id, sent.messageId)).toMatchObject({ message: { file: { id: sent.fileId } }, transfer: { state: "done", direction: "out" } });
    await t.world.until(() => [a, b].every(sent => t.done(bob, id, sent.messageId) && t.done(carol, id, sent.messageId)), 4 * 60_000, 1000);
    for (const member of [bob, carol]) for (const sent of [a, b]) expect(sha(t.got(member, id, sent.messageId).bytes!)).toBe(sent.meta.d);
    // No copy is left over: each one kept is its message's.
    const records = [...t.files.get(alice)!.store.records.values()].map(r => ({ id: r.id, message: r.group?.message }));
    expect(records).toEqual(expect.arrayContaining([{ id: a.fileId, message: a.messageId }, { id: b.fileId, message: b.messageId }]));
    expect(records).toHaveLength(2);
  });

  it("of the same bytes sent at once, one whose announcement fails takes no other's copy, and a copy whose send failed is passed over", async () => {
    const t = new FilesWorld();
    const { peers: [alice, bob], id } = await t.mesh(["alice", "bob"]);
    const bytes = pattern(50_000, 22), store = t.files.get(alice)!.store;
    // As the app and the CLI do: a send that did not go has its copy deleted.
    const send = (fileId: string, file: GroupFileMeta, text: string) => alice.groups.sendFile(id, text, file, fileId)
      .then(async sent => { if (sent.error) await store.remove(fileId); return sent; }, async (error: unknown) => { await store.remove(fileId); throw error; });
    const staged = await Promise.all(["a.bin", "b.bin", "c.bin"].map(name => t.stage(alice, id, bytes, { name })));
    // The second's text is empty: the group refuses it once the first is announced, before the third.
    const results = await Promise.all(staged.map(({ fileId, file }, i) => send(fileId, file, i === 1 ? " " : groupFileFallback(file))));
    expect(results.map(r => r.error)).toEqual([null, "Nothing to send", null]);
    // A send whose session fails to keep it (it throws, no "not sent"), then the same bytes again.
    const session = (alice.groups as unknown as { sessions: Map<string, { sendText: (...args: unknown[]) => Promise<unknown> }> }).sessions.get(id)!;
    const sendText = session.sendText;
    session.sendText = async () => { throw new Error("The disk is full"); };
    const lost = await t.stage(alice, id, bytes, { name: "d.bin" });
    await expect(send(lost.fileId, lost.file, "lost")).rejects.toThrow("The disk is full");
    session.sendText = sendText;
    const again = await t.stage(alice, id, bytes, { name: "e.bin" });
    const last = await send(again.fileId, again.file, "again");
    const sent = [{ ...staged[0], messageId: results[0].messageId! }, { ...staged[2], messageId: results[2].messageId! }, { ...again, messageId: last.messageId! }];
    for (const { fileId, messageId } of sent) expect(t.got(alice, id, messageId)).toMatchObject({ message: { file: { id: fileId } }, transfer: { state: "done" }, bytes });
    await t.world.until(() => sent.every(({ messageId }) => t.done(bob, id, messageId)), 4 * 60_000, 1000);
    for (const { messageId } of sent) expect(sha(t.got(bob, id, messageId).bytes!)).toBe(sha(bytes));
    expect([...store.records.keys()].sort()).toEqual(sent.map(s => s.fileId).sort());
  });

  it("the same bytes sent one after the other, and other bytes sent at once, are each their own message's file", async () => {
    const t = new FilesWorld();
    const { peers: [alice, bob], id } = await t.mesh(["alice", "bob"]);
    const bytes = pattern(40_000, 23);
    const first = await t.send(alice, id, bytes, { name: "a.bin" });
    const second = await t.send(alice, id, bytes, { name: "a.bin" });
    const others = await Promise.all([t.send(alice, id, pattern(30_000, 24)), t.send(alice, id, pattern(30_000, 25))]);
    const sent = [first, second, ...others];
    for (const { fileId, messageId } of sent) expect(t.got(alice, id, messageId)).toMatchObject({ message: { file: { id: fileId } }, transfer: { state: "done" } });
    await t.world.until(() => sent.every(({ messageId }) => t.done(bob, id, messageId)), 4 * 60_000, 1000);
    for (const { messageId, meta } of sent) expect(sha(t.got(bob, id, messageId).bytes!)).toBe(meta.d);
    expect([...t.files.get(alice)!.store.records.values()].every(r => r.group)).toBe(true);
  });

  it("over edges that agreed files/4 the bytes go as binary messages, and each copy is checked against the author's digest", async () => {
    const t = new FilesWorld();
    const { peers: [alice, bob, carol], id } = await t.mesh(["alice", "bob", "carol"], true);
    const bytes = pattern(5 * 16 * 1024 + 99, 4);
    const { messageId } = await t.send(alice, id, bytes);
    await t.world.until(() => t.done(bob, id, messageId) && t.done(carol, id, messageId), 5 * 60_000, 500);
    expect(t.got(bob, id, messageId).bytes).toEqual(bytes);
    expect(t.got(carol, id, messageId).bytes).toEqual(bytes);
    const data = t.seen.filter(s => s.frame.t === "pf-data");
    expect(data.length).toBeGreaterThanOrEqual(12);
    expect(data.every(s => s.frame.data instanceof Uint8Array)).toBe(true);
  });

  it("while a file arrives, its progress asks for a state at a 1:1 file's pace (250 ms), not within 50 ms of each part", async () => {
    const t = new FilesWorld();
    const { peers: [alice, bob], id } = await t.mesh(["alice", "bob"]);
    // Each state Bob's engine asks for, with the wait it asks for and what his file's row shows then.
    const asked: { delayMs: number | undefined; view: FileTransferView | undefined }[] = [];
    const emit = bob.host.emit.bind(bob.host);
    bob.host.emit = (delayMs?: number) => {
      asked.push({ delayMs, view: [...t.files.get(bob)!.transfers.values()].find(v => v.direction === "in") });
      emit();
    };
    const bytes = pattern(300_000, 5);
    const { messageId } = await t.send(alice, id, bytes);
    await t.world.until(() => t.done(bob, id, messageId), 60_000);
    expect(t.got(bob, id, messageId).bytes).toEqual(bytes);
    const progress = asked.filter(a => a.view?.state === "transferring" && !a.view.stage && a.view.transferred > 0);
    expect(progress.length).toBeGreaterThanOrEqual(3);
    for (const a of progress) expect(a.delayMs).toBe(250);
    // Its other steps (asked, done) are not held back.
    expect(asked.some(a => a.view?.state === "done" && a.delayMs === undefined)).toBe(true);
  });

  it("the pace and not being in the group are known before the bytes are copied in, as the announcement answers them", async () => {
    limits.announcePerMinute = 1;
    const t = new FilesWorld();
    const { peers: [alice], id } = await t.mesh(["alice", "bob"]);
    expect(alice.groups.fileCheck(id)).toEqual({ error: null });
    await t.send(alice, id, pattern(1_000));
    const paced = "You sent many files to this group just now. Wait a minute.";
    expect(alice.groups.fileCheck(id)).toEqual({ error: paced });
    const fileId = groupFileId(id, "out");
    expect(await alice.groups.sendFile(id, "again", { name: "a.bin", mime: "application/octet-stream", size: 1, d: sha(new Uint8Array(1)) }, fileId)).toEqual({ error: paced });
    expect(alice.groups.fileCheck("no-such-group")).toEqual({ error: "You are not in this group yet" });
  });

  it("a caption is the text under it; a voice message is fetched by itself", async () => {
    const t = new FilesWorld();
    const { peers: [alice, bob], id } = await t.mesh(["alice", "bob"]);
    const voice = { duration: 4_000, peaks: [0, 120, 255, 40] };
    const { messageId } = await t.send(alice, id, pattern(40_000, 3), { name: "voice.webm", mime: "audio/webm", voice }, "Listen to this");
    await t.world.until(() => t.done(bob, id, messageId), 60_000);
    expect(t.got(bob, id, messageId).message).toMatchObject({ text: "Listen to this", file: { voice } });
  });

  it("a voice message past the automatic size, or past what the group fetches by itself, waits for a Download", async () => {
    Object.assign(limits, { autoBytes: 50_000, autoBytesPerGroup: 100_000 });
    const t = new FilesWorld();
    const { peers: [alice, bob], id } = await t.mesh(["alice", "bob"]);
    const voice = { duration: 1_000, peaks: [1, 2, 3] };
    const big = await t.send(alice, id, pattern(60_000, 7), { name: "big.webm", mime: "audio/webm", voice });
    const sent = [];
    for (let i = 0; i < 3; i++) sent.push(await t.send(alice, id, pattern(40_000, 70 + i), { name: `v${i}.webm`, mime: "audio/webm", voice }));
    await t.world.until(() => sent.slice(0, 2).every(({ messageId }) => t.done(bob, id, messageId)), 60_000);
    await t.world.run(5_000);
    for (const { messageId } of [big, sent[2]]) expect(t.got(bob, id, messageId)).toMatchObject({ transfer: { state: "transferring", stage: "asking" }, bytes: undefined });
    expect(t.seen.filter(s => s.frame.t === "group-want").map(s => s.frame.id)).toEqual(sent.slice(0, 2).map(s => s.messageId));
    await bob.groups.downloadFile(t.got(bob, id, big.messageId).message!.file!.id);
    await t.world.until(() => t.done(bob, id, big.messageId), 60_000);
    expect(sha(t.got(bob, id, big.messageId).bytes!)).toBe(big.meta.d);
  });

  it("a member away during the announcement gets it later from a member that is not the author, the author gone", async () => {
    const t = new FilesWorld();
    const { peers: [alice, bob, carol], id } = await t.mesh(["alice", "bob", "carol"]);
    carol.online = false;
    await t.world.run(2_000);
    const bytes = pattern(200_000, 5);
    const { messageId, meta } = await t.send(alice, id, bytes);
    await t.world.until(() => t.done(bob, id, messageId), 60_000);
    alice.online = false;
    await t.world.run(2_000);
    t.world.reopen(carol);
    await t.world.until(() => t.done(carol, id, messageId), 5 * 60_000);
    expect(sha(t.got(carol, id, messageId).bytes!)).toBe(meta.d);
    expect(t.seen.filter(s => s.to === "carol" && s.frame.t === "pf-offer").map(s => s.from)).toEqual(["bob"]);
  });

  it("a member that heard a file's Delete for everyone before its message keeps nothing of the file: no record, no want, no bytes", async () => {
    const t = new FilesWorld();
    const { peers: [alice, bob, carol], id } = await t.mesh(["alice", "bob", "carol"]);
    bob.online = false;
    await t.world.run(2_000);
    const { messageId } = await t.send(alice, id, pattern(150_000, 9));
    await t.world.until(() => t.done(carol, id, messageId), 60_000);
    // The removal reached Bob first (an edge's resend of its author's edits goes before the catch-up).
    await bob.groups.removed(id, messageId);
    const from = t.seen.length;
    t.world.reopen(bob);
    await t.world.until(() => t.seen.slice(from).some(s => s.to === "bob" && s.frame.t === "group-msg"), 60_000);
    await t.world.run(30_000);
    expect(t.got(bob, id, messageId).message).toBeUndefined();
    expect([...t.files.get(bob)!.store.records.values()]).toEqual([]);
    expect(t.files.get(bob)!.store.bytes.size).toBe(0);
    expect(t.seen.slice(from).filter(s => s.from === "bob" && (s.frame.t === "group-want" || s.frame.t === "group-have"))).toEqual([]);
  });

  for (const completes of [false, true]) it(`a member whose device hears a file's Delete for everyone while it takes its announcement${completes ? " (the whole copy completing one handed on stripped)" : ""} keeps nothing of the file, after a start too`, async () => {
    const t = new FilesWorld();
    const { peers: [alice, bob], id } = await t.mesh(["alice", "bob", "carol"]);
    if (completes) {
      // The file comes with the whole copy that completes a stripped one shown already: its row is stored if missing, as
      // the node's `completeGroupMessage` does.
      const session = (bob.groups as unknown as { sessions: Map<string, { provisional: Set<string> }> }).sessions.get(id)!;
      session.provisional.delete = () => true;
      bob.host.completeMessage = async message => { await bob.host.storeMessage(message); };
    }
    // Bob's room for files is read slowly (real I/O): the removal lands while it is read.
    const store = t.files.get(bob)!.store;
    let read: ((room: number | null) => void) | undefined;
    store.room = () => read ? Promise.resolve(null) : new Promise(resolve => { read = resolve; });
    const { messageId } = await t.send(alice, id, pattern(150_000, 11));
    await t.world.until(() => !!read, 60_000);
    await bob.groups.removed(id, messageId);
    read!(null);
    await t.world.run(30_000);
    expect(t.got(bob, id, messageId).message).toBeUndefined();
    expect([...store.records.values()]).toEqual([]);
    expect(store.bytes.size).toBe(0);
    // Not asked for again: neither now nor once its app starts again.
    const from = t.seen.length;
    await t.world.run(60_000);
    await t.restart(bob);
    await t.world.run(60_000);
    expect([...store.records.values()]).toEqual([]);
    expect(t.seen.slice(from).filter(s => s.from === "bob" && s.frame.t === "group-want")).toEqual([]);
  });

  it("a member back from away gets every file a connected member holds, its app started again and the authors gone, past what one group-have names", async () => {
    const t = new FilesWorld();
    limits.haveIds = 2;
    const { peers: [alice, bob, carol], id } = await t.mesh(["alice", "bob", "carol"]);
    carol.online = false;
    await t.world.run(2_000);
    const sent = [];
    for (let i = 0; i < 5; i++) sent.push(await t.send(alice, id, pattern(20_000, 20 + i), { name: `alice-${i}.bin` }));
    await t.world.until(() => sent.every(s => t.done(bob, id, s.messageId)), 5 * 60_000);
    // Bob's app starts again: what it queued to say is gone, and on an edge that opens it names a few of its files.
    await t.restart(bob);
    alice.online = false;
    await t.world.run(2_000);
    t.world.reopen(carol);
    await t.world.until(() => sent.every(s => t.done(carol, id, s.messageId)), 5 * 60_000);
    for (const s of sent) expect(sha(t.got(carol, id, s.messageId).bytes!)).toBe(s.meta.d);
    expect(new Set(t.seen.filter(s => s.to === "carol" && s.frame.t === "pf-offer").map(s => s.from))).toEqual(new Set(["bob"]));
  });

  it("a Download of an older file, the asker's app started again and the author gone, comes from a connected member that holds it", async () => {
    const t = new FilesWorld();
    limits.haveIds = 1;
    const { peers: [alice, bob, carol], id } = await t.mesh(["alice", "bob", "carol"]);
    t.files.get(carol)!.settings.autoDownloads = false;
    const sent = [];
    for (let i = 0; i < 3; i++) sent.push(await t.send(alice, id, pattern(20_000, 30 + i), { name: `alice-${i}.bin` }));
    await t.world.until(() => sent.every(s => t.done(bob, id, s.messageId)) && sent.every(s => !!t.got(carol, id, s.messageId).message?.file), 5 * 60_000);
    alice.online = false;
    await t.restart(carol);
    await t.world.run(20_000);
    for (const s of sent) {
      await carol.groups.downloadFile(t.got(carol, id, s.messageId).message!.file!.id);
      await t.world.until(() => t.done(carol, id, s.messageId), 2 * 60_000);
      expect(sha(t.got(carol, id, s.messageId).bytes!)).toBe(s.meta.d);
    }
  });

  it("a connected member that does not hold a file is asked for it once, then again when its edge opens again", async () => {
    const t = new FilesWorld();
    const { peers: [alice, bob, carol], id } = await t.mesh(["alice", "bob", "carol"]);
    t.files.get(bob)!.settings.autoDownloads = false;
    // Alice's offer to carol never comes, and she goes: carol is left with bob, who did not fetch it.
    t.hold = (from, to, frame) => from === alice && to === carol && frame.t === "pf-offer";
    const { messageId, meta } = await t.send(alice, id, pattern(20_000, 40));
    await t.world.until(() => !!t.got(bob, id, messageId).message?.file && t.seen.some(s => s.from === "carol" && s.to === "alice" && s.frame.t === "group-want"), 60_000);
    alice.online = false;
    const asked = () => t.seen.filter(s => s.from === "carol" && s.to === "bob" && s.frame.t === "group-want").length;
    await t.world.until(() => asked() === 1 && t.got(carol, id, messageId).transfer?.wait === "nobody", 5 * 60_000);
    expect(t.seen.filter(s => s.from === "bob" && s.to === "carol" && s.frame.t === "group-want-no").map(s => s.frame.why)).toEqual(["gone"]);
    // Round after round, bob is not asked again: he said he does not have it.
    await t.world.run(4 * GROUP_FILE_LIMITS.wantWaitMs);
    expect(asked()).toBe(1);
    expect(t.got(carol, id, messageId).transfer).toMatchObject({ state: "transferring", stage: "waiting", wait: "nobody" });
    // His edge opens again: he may have fetched it meanwhile, so he is asked once more.
    bob.online = false;
    await t.world.run(2_000);
    t.world.reopen(bob);
    await t.world.until(() => asked() === 2, 5 * 60_000);
    await t.world.run(4 * GROUP_FILE_LIMITS.wantWaitMs);
    expect(asked()).toBe(2);
    // The author is back: the file comes.
    t.hold = null;
    t.world.reopen(alice);
    await t.world.until(() => t.done(carol, id, messageId), 5 * 60_000);
    expect(sha(t.got(carol, id, messageId).bytes!)).toBe(meta.d);
  });

  it("a holder serving other bytes is refused as damaged, and the next holder is asked", async () => {
    const t = new FilesWorld();
    const { peers: [alice, bob, carol], id } = await t.mesh(["alice", "bob", "carol"]);
    carol.online = false;
    await t.world.run(2_000);
    const { messageId, meta } = await t.send(alice, id, pattern(150_000, 9));
    await t.world.until(() => t.done(bob, id, messageId), 60_000);
    // The author's copy goes bad: what it serves no longer matches the digest it signed.
    t.files.get(alice)!.store.corrupt = true;
    t.world.reopen(carol);
    await t.world.until(() => t.done(carol, id, messageId), 5 * 60_000);
    expect(sha(t.got(carol, id, messageId).bytes!)).toBe(meta.d);
    expect(t.seen.some(s => s.from === "carol" && s.to === "alice" && s.frame.t === "pf-refuse" && s.frame.why === "damaged")).toBe(true);
    expect(t.seen.filter(s => s.to === "carol" && s.frame.t === "pf-offer").map(s => s.from)).toEqual(["alice", "bob"]);
  });

  it("a file every holder serves damaged is fetched once, then shows it arrived damaged until Download asks again", async () => {
    const t = new FilesWorld();
    const { peers: [alice, bob], id } = await t.mesh(["alice", "bob"]);
    // The author's copy (or the author) serves bytes that do not match the digest it signed, and nobody else holds it.
    t.files.get(alice)!.store.corrupt = true;
    const { messageId, meta } = await t.send(alice, id, pattern(200_000, 3));
    await t.world.run(10 * 60_000);
    const damaged = () => t.seen.filter(s => s.from === "bob" && s.frame.t === "pf-refuse" && s.frame.why === "damaged").length;
    expect(damaged()).toBe(1);
    const { message, transfer } = t.got(bob, id, messageId);
    expect(transfer).toMatchObject({ state: "failed", direction: "in", retry: true, error: expect.stringContaining("damaged") });
    // Kept so: a restart does not fetch it again by itself.
    expect(t.files.get(bob)!.store.records.get(message!.file!.id)!.transfer).toMatchObject({ state: "failed" });
    // Cancelled, it waits for a Download as any other, its record too: it shows no transfer once a state carried that.
    await bob.groups.haltFile(message!.file!.id);
    t.sent(bob);
    expect(t.files.get(bob)!.transfers.has(message!.file!.id)).toBe(false);
    expect(t.got(bob, id, messageId).transfer).toMatchObject({ state: "transferring", stage: "asking" });
    // Download asks every holder again: the author's copy is good now.
    t.files.get(alice)!.store.corrupt = false;
    await bob.groups.downloadFile(message!.file!.id);
    await t.world.until(() => t.done(bob, id, messageId), 60_000);
    expect(sha(t.got(bob, id, messageId).bytes!)).toBe(meta.d);
    expect(damaged()).toBe(1);
  });

  // agents#1672: past its day's bytes (`serveBytesPerDay`) the author answered `busy`, and every member's file read
  // "Busy, trying again soon" until the next UTC midnight.
  it("a file whose only holder served its day says so, not that it tries again soon", async () => {
    const t = new FilesWorld();
    const { peers: [alice, bob], id } = await t.mesh(["alice", "bob"]);
    limits.serveBytesPerDay = 120_000;
    const one = await t.send(alice, id, pattern(100_000, 1));
    await t.world.until(() => t.done(bob, id, one.messageId), 60_000);
    const two = await t.send(alice, id, pattern(100_000, 2));
    await t.world.until(() => t.seen.some(s => s.from === "alice" && s.to === "bob" && s.frame.t === "group-want-no"), 60_000);
    await t.world.run(1_000);
    expect([...new Set(t.seen.filter(s => s.frame.t === "group-want-no").map(s => s.frame.why))]).toEqual(["day"]);
    expect(t.got(bob, id, two.messageId).transfer).toMatchObject({ state: "transferring", stage: "waiting", wait: "day",
      note: "Its holders have shared all they can today; it comes when another member has it, or tomorrow" });
  });

  it("a file that cannot come says why: its only holder busy, or its bytes damaged (with Ask again)", async () => {
    const t = new FilesWorld();
    const { peers: [alice, bob], id } = await t.mesh(["alice", "bob"]);
    // Alice's edge is up and she answers: busy, serving turned off.
    t.files.get(alice)!.settings.serveFiles = false;
    const one = await t.send(alice, id, pattern(50_000, 1));
    await t.world.until(() => t.seen.some(s => s.from === "alice" && s.to === "bob" && s.frame.t === "group-want-no"), 60_000);
    await t.world.run(1_000);
    expect(t.got(bob, id, one.messageId).transfer).toMatchObject({ state: "transferring", stage: "waiting", wait: "busy" });
    expect(t.got(bob, id, one.messageId).transfer!.stalled).toBeUndefined();
    // Her copy goes bad: what she serves fails the author's digest.
    t.files.get(alice)!.settings.serveFiles = true;
    t.files.get(alice)!.store.corrupt = true;
    const two = await t.send(alice, id, pattern(50_000, 2));
    await t.world.until(() => t.seen.some(s => s.from === "bob" && s.frame.t === "pf-refuse" && s.frame.why === "damaged"), 60_000);
    await t.world.run(1_000);
    // Nobody else holds it: it is fetched no more, and its person can ask again.
    expect(t.got(bob, id, two.messageId).transfer).toMatchObject({ state: "failed", retry: true, error: expect.stringContaining("damaged") });
    // Nobody else in reach: the line for that, not a stale cause.
    alice.online = false;
    await t.world.run(GROUP_FILE_LIMITS.wantWaitMs + 2_000);
    expect(t.got(bob, id, one.messageId).transfer).toMatchObject({ stage: "waiting", wait: "nobody" });
  });

  it("a damaged copy, its other holder out of reach, waits as damaged with Ask again, then as nobody having it", async () => {
    const t = new FilesWorld();
    const { peers: [alice, bob, carol], id } = await t.mesh(["alice", "bob", "carol"]);
    carol.online = false;
    await t.world.run(2_000);
    const { messageId } = await t.send(alice, id, pattern(150_000, 9));
    await t.world.until(() => t.done(bob, id, messageId), 60_000);
    t.files.get(alice)!.store.corrupt = true;
    // Bob's copy is known here, and his offer of it never comes.
    t.hold = (from, to, frame) => from === bob && to === carol && frame.t === "pf-offer";
    t.world.reopen(carol);
    await t.world.until(() => t.seen.some(s => s.from === "carol" && s.to === "alice" && s.frame.t === "pf-refuse" && s.frame.why === "damaged"), 5 * 60_000);
    await t.world.until(() => t.got(carol, id, messageId).transfer?.wait === "damaged", GROUP_FILE_LIMITS.wantWaitMs + 2_000);
    expect(t.got(carol, id, messageId).transfer).toMatchObject({ state: "transferring", stage: "waiting", wait: "damaged", stalled: true });
    bob.online = false;
    await t.world.run(2 * GROUP_FILE_LIMITS.wantWaitMs + 2_000);
    expect(t.got(carol, id, messageId).transfer).toMatchObject({ state: "transferring", stage: "waiting", wait: "nobody" });
  });

  it("a file this device has no room for is not fetched by itself, and one whose room went before the offer stops and says so", async () => {
    const t = new FilesWorld();
    const { peers: [alice, bob, carol], id } = await t.mesh(["alice", "bob", "carol"]);
    const store = t.files.get(bob)!.store;
    store.roomLeft = 100_000;
    const wants = (messageId: string) => t.seen.filter(s => s.from === "bob" && s.frame.t === "group-want" && s.frame.id === messageId).length;
    const offers = () => t.seen.filter(s => s.to === "bob" && s.frame.t === "pf-offer").length;
    // Under the automatic size, but more than the room here: it waits for a Download, which says why it cannot come.
    const auto = await t.send(alice, id, pattern(300_000, 9));
    await t.world.until(() => t.done(carol, id, auto.messageId), 60_000);
    await t.world.run(5 * 60_000);
    expect(wants(auto.messageId)).toBe(0);
    expect(t.got(bob, id, auto.messageId).transfer).toMatchObject({ state: "transferring", stage: "asking" });
    await expect(bob.groups.downloadFile(t.got(bob, id, auto.messageId).message!.file!.id)).rejects.toThrow("Not enough space on this device for this file");
    // Downloaded with room, the room gone before a holder offers: the offer is refused once, and the file stops and says so.
    store.roomLeft = 10_000_000;
    let checks = 0;
    store.room = async () => (checks++ === 0 ? 10_000_000 : 50_000);
    const fileId = t.got(bob, id, auto.messageId).message!.file!.id;
    await bob.groups.downloadFile(fileId);
    const before = offers();
    await t.world.run(5 * 60_000);
    expect(t.seen.filter(s => s.from === "bob" && s.frame.t === "pf-refuse" && s.frame.why === "no-room").length).toBe(1);
    expect(offers() - before).toBe(1);
    expect(t.got(bob, id, auto.messageId).transfer).toMatchObject({ state: "failed", direction: "in", retry: true, error: "Not enough space on this device for this file" });
    // Kept so: a restart does not ask for it again by itself.
    expect(store.records.get(fileId)!.transfer).toMatchObject({ state: "failed" });
    // With room again, Download brings it.
    store.room = async () => null;
    await bob.groups.downloadFile(fileId);
    await t.world.until(() => t.done(bob, id, auto.messageId), 60_000);
    expect(sha(t.got(bob, id, auto.messageId).bytes!)).toBe(auto.meta.d);
  });

  it("resuming a paused file checks room against the bytes still to come, not its whole size", async () => {
    const t = new FilesWorld();
    const { peers: [alice, bob], id } = await t.mesh(["alice", "bob"]);
    const store = t.files.get(bob)!.store;
    const total = 400_000, cut = 256 * 1024;
    let holding = true;
    t.hold = (from, to, frame) => holding && from === alice && to === bob && frame.t === "pf-data" && (frame.offset as number) >= cut;
    const sent = await t.send(alice, id, pattern(total, 11));
    await t.world.until(() => (t.got(bob, id, sent.messageId).transfer?.transferred ?? 0) >= cut, 60_000);
    const fileId = t.got(bob, id, sent.messageId).message!.file!.id;
    await bob.groups.haltFile(fileId, true);
    await t.world.run(1_000);
    holding = false;
    const left = total - (t.got(bob, id, sent.messageId).transfer?.transferred ?? 0);
    expect(left).toBeGreaterThan(0);
    // Less than the bytes still to come: refused.
    store.roomLeft = left - 1;
    await expect(bob.groups.downloadFile(fileId)).rejects.toThrow("Not enough space on this device for this file");
    // More than the bytes still to come, though less than the whole file: resumes and finishes.
    store.roomLeft = left + 10_000;
    expect(store.roomLeft).toBeLessThan(total);
    await bob.groups.downloadFile(fileId);
    await t.world.until(() => t.done(bob, id, sent.messageId), 60_000);
    expect(sha(t.got(bob, id, sent.messageId).bytes!)).toBe(sent.meta.d);
  });

  /**
   * Each file fetched by itself was checked against the room alone, not beside the files already coming: six 8 MiB files
   * with 38.9 MiB free were all asked for, and the two past the room ended "Not enough space". Each counts the ones
   * still to come before it: the first four come, the other two wait for a Download.
   */
  it("of six files fetched by themselves at once that fit only four at a time, four come and the rest wait for a Download", async () => {
    const t = new FilesWorld();
    const { peers: [alice, bob], id } = await t.mesh(["alice", "bob"]);
    const store = t.files.get(bob)!.store, MiB = 1024 * 1024, room = Math.round(38.9 * MiB);
    // The room shrinks as bytes are stored here, as a disk's does.
    const used = () => [...store.bytes].reduce((n, [file, bytes]) => n + (store.records.get(file)?.direction === "in" ? bytes.length : 0), 0);
    store.room = async () => room - used();
    const sent = await Promise.all([0, 1, 2, 3, 4, 5].map(i => t.send(alice, id, pattern(8 * MiB, i + 1), { name: `g${i}.bin` })));
    const order = sent.map(s => s.messageId).sort((a, b) => bob.messages.findIndex(m => m.id === a) - bob.messages.findIndex(m => m.id === b));
    await t.world.until(() => sent.every(s => t.got(bob, id, s.messageId).message), 60_000);
    // One at a time from the one holder: 32 MiB take a while.
    await t.world.until(() => order.slice(0, 4).every(messageId => t.done(bob, id, messageId)), 60 * 60_000, 5_000);
    await t.world.run(5 * 60_000);
    const wanted = (messageId: string) => t.seen.some(s => s.from === "bob" && s.frame.t === "group-want" && s.frame.id === messageId);
    expect(order.map(wanted)).toEqual([true, true, true, true, false, false]);
    expect(order.map(messageId => t.done(bob, id, messageId))).toEqual([true, true, true, true, false, false]);
    for (const messageId of order.slice(4)) expect(t.got(bob, id, messageId).transfer).toMatchObject({ state: "transferring", stage: "asking" });
    expect(used()).toBeLessThanOrEqual(room);
  });

  /**
   * The files the 1:1 chats took and still wait for were not counted either: a group file fetched by itself beside
   * them went past the room. One that fits only without them waits for a Download; a smaller one beside them comes.
   */
  it("a file fetched by itself counts what the 1:1 chats still have to come: one that fits only without it waits for a Download", async () => {
    const t = new FilesWorld();
    const { peers: [alice, bob], id } = await t.mesh(["alice", "bob"]);
    const files = t.files.get(bob)!;
    files.store.roomLeft = 1_000_000;
    files.chatsComing = 500_000;
    const wanted = (messageId: string) => t.seen.some(s => s.from === "bob" && s.frame.t === "group-want" && s.frame.id === messageId);
    const big = await t.send(alice, id, pattern(600_000, 3), { name: "big.bin" });
    await t.world.run(60_000);
    expect(wanted(big.messageId)).toBe(false);
    expect(t.got(bob, id, big.messageId).transfer).toMatchObject({ state: "transferring", stage: "asking" });
    const small = await t.send(alice, id, pattern(400_000, 4), { name: "small.bin" });
    await t.world.until(() => t.done(bob, id, small.messageId), 60_000);
  });

  /**
   * A 1:1 offer waiting shows the room left beside the group files still coming: the desk says when that changes, as a
   * file is asked for and as it ends, so the offer's room is read again then (`FileDesk.comingChanged`).
   */
  it("says what still comes changed when a file fetched by itself is asked for and when it ends", async () => {
    const t = new FilesWorld();
    const { peers: [alice, bob], id } = await t.mesh(["alice", "bob"]);
    const files = t.files.get(bob)!;
    files.coming.length = 0;
    const sent = await t.send(alice, id, pattern(400_000, 7), { name: "told.bin" });
    await t.world.until(() => t.done(bob, id, sent.messageId), 60_000);
    expect(files.coming).toEqual([400_000, 0]);
  });

  /**
   * A holder's offer was checked against the room alone too: the room taken meanwhile (a 1:1 file under way, another
   * group file asked for before it), the offer was taken and the disk filled part way. Counted beside the files still
   * to come before it, the one that does not fit waits for a Download, its holder told there is no room.
   */
  it("a holder's offer that fits only without the files still to come before it is refused, and the file waits for a Download", async () => {
    const t = new FilesWorld();
    const { peers: [alice, bob, carol], id } = await t.mesh(["alice", "bob", "carol"]);
    const files = t.files.get(bob)!;
    const used = () => [...files.store.bytes].reduce((n, [file, bytes]) => n + (files.store.records.get(file)?.direction === "in" ? bytes.length : 0), 0);
    files.store.room = async () => 1_000_000 - used();
    // Both asked for while they fit, each of its author; their offers held until the room changed.
    t.hold = (_from, to, frame) => to === bob && frame.t === "pf-offer";
    const first = await t.send(alice, id, pattern(400_000, 5), { name: "first.bin" });
    await t.world.until(() => t.seen.some(s => s.from === "bob" && s.frame.t === "group-want" && s.frame.id === first.messageId), 60_000);
    const second = await t.send(carol, id, pattern(400_000, 6), { name: "second.bin" });
    await t.world.until(() => t.seen.filter(s => s.to === "bob" && s.frame.t === "pf-offer").length === 2, 60_000);
    // A 1:1 file taken meanwhile still has 300 kB to come: the first fits beside it, the second not beside both.
    files.chatsComing = 300_000;
    t.release(id);
    await t.world.until(() => t.done(bob, id, first.messageId), 60_000);
    await t.world.run(60_000);
    expect(t.seen.filter(s => s.from === "bob" && s.frame.t === "pf-refuse").map(s => [s.to, s.frame.why])).toEqual([["carol", "no-room"]]);
    expect(t.got(bob, id, second.messageId).transfer).toMatchObject({ state: "transferring", stage: "asking" });
    expect(files.store.records.get(t.got(bob, id, second.messageId).message!.file!.id)!.group).not.toHaveProperty("auto");
  });

  it("a holder that stalls mid-way is left, and the next holder goes on from the bytes stored here", async () => {
    const t = new FilesWorld();
    const { peers: [alice, bob, carol], id } = await t.mesh(["alice", "bob", "carol"]);
    carol.online = false;
    await t.world.run(2_000);
    const size = 600_000, cut = 256 * 1024;
    const { messageId, meta } = await t.send(alice, id, pattern(size, 11));
    await t.world.until(() => t.done(bob, id, messageId), 60_000);
    // Alice's bytes to Carol stop coming past the first 256 KiB, as when her app is killed mid-way.
    t.hold = (from, to, frame) => from === alice && to === carol && frame.t === "pf-data" && (frame.offset as number) >= cut;
    t.world.reopen(carol);
    await t.world.until(() => t.seen.some(s => s.from === "carol" && s.to === "bob" && s.frame.t === "pf-accept"), 5 * 60_000);
    const accepted = t.seen.find(s => s.from === "carol" && s.to === "bob" && s.frame.t === "pf-accept")!.frame;
    expect(accepted.offset).toBe(cut);
    await t.world.until(() => t.done(carol, id, messageId), 5 * 60_000);
    expect(sha(t.got(carol, id, messageId).bytes!)).toBe(meta.d);
    const fromBob = t.seen.filter(s => s.from === "bob" && s.to === "carol" && s.frame.t === "pf-data").map(s => s.frame.offset as number);
    expect(Math.min(...fromBob)).toBe(cut);
  });

  it("a holder whose app goes away mid-way is left as soon as another holder is in reach, not a stall's wait later", async () => {
    const t = new FilesWorld();
    const { peers: [alice, bob, carol], id } = await t.mesh(["alice", "bob", "carol"]);
    carol.online = false;
    await t.world.run(2_000);
    const size = 600_000, cut = 256 * 1024;
    const { messageId, meta } = await t.send(alice, id, pattern(size, 11));
    await t.world.until(() => t.done(bob, id, messageId), 60_000);
    // Only Bob holds it for Carol (Alice's app is closed), and his bytes stop past the first 256 KiB.
    alice.online = false;
    t.hold = (from, to, frame) => from === bob && to === carol && frame.t === "pf-data" && (frame.offset as number) >= cut;
    t.world.reopen(carol);
    await t.world.until(() => [...t.files.get(carol)!.transfers.values()].some(v => v.transferred >= cut), 5 * 60_000);
    // Bob's app closes, and Alice's opens again.
    bob.online = false;
    t.hold = null;
    t.world.reopen(alice);
    const gone = t.world.now;
    await t.world.until(() => t.seen.some(s => s.from === "alice" && s.to === "carol" && s.frame.t === "pf-offer"), 5 * 60_000);
    // Asked once Alice is in reach again, not once a stall's `wantWaitMs` went by.
    expect(t.world.now - gone).toBeLessThan(GROUP_FILE_LIMITS.wantWaitMs / 2);
    await t.world.until(() => t.done(carol, id, messageId), 5 * 60_000);
    expect(sha(t.got(carol, id, messageId).bytes!)).toBe(meta.d);
    // From the bytes stored here.
    const toAlice = t.seen.filter(s => s.from === "carol" && s.to === "alice" && s.frame.t === "pf-accept").map(s => s.frame.offset as number);
    expect(toAlice).toEqual([cut]);
  });

  it("a holder whose app goes away mid-way, with no other holder in reach, goes on from the bytes stored here when it comes back", async () => {
    const t = new FilesWorld();
    const { peers: [alice, bob, carol], id } = await t.mesh(["alice", "bob", "carol"]);
    carol.online = false;
    await t.world.run(2_000);
    const size = 600_000, cut = 256 * 1024;
    const { messageId, meta } = await t.send(alice, id, pattern(size, 11));
    await t.world.until(() => t.done(bob, id, messageId), 60_000);
    alice.online = false;
    t.hold = (from, to, frame) => from === bob && to === carol && frame.t === "pf-data" && (frame.offset as number) >= cut;
    t.world.reopen(carol);
    await t.world.until(() => [...t.files.get(carol)!.transfers.values()].some(v => v.transferred >= cut), 5 * 60_000);
    bob.online = false;
    t.hold = null;
    await t.world.run(10_000);
    t.world.reopen(bob);
    await t.world.until(() => t.done(carol, id, messageId), 5 * 60_000);
    expect(sha(t.got(carol, id, messageId).bytes!)).toBe(meta.d);
    const fromBob = t.seen.filter(s => s.from === "bob" && s.to === "carol" && s.frame.t === "pf-data").map(s => s.frame.offset as number);
    expect(fromBob.filter(offset => offset < cut).length).toBe(cut / (16 * 1024));
  });

  it("a file cut mid-way by a restart shows the bytes stored here while it waits for a holder, and counts only the rest as still to come", async () => {
    const t = new FilesWorld();
    const { peers: [alice, bob], id } = await t.mesh(["alice", "bob"]);
    const size = 600_000, cut = 256 * 1024;
    t.hold = (from, to, frame) => from === alice && to === bob && frame.t === "pf-data" && (frame.offset as number) >= cut;
    const { messageId, meta } = await t.send(alice, id, pattern(size, 11));
    await t.world.until(() => (t.got(bob, id, messageId).transfer?.transferred ?? 0) >= cut, 5 * 60_000);
    // Alice's app closes (the transfer ends, what came is kept), then Bob's starts again: nobody holds the file in reach.
    alice.online = false;
    t.hold = null;
    await t.world.run(10_000);
    await t.restart(bob);
    await t.world.run(10_000);
    expect(t.got(bob, id, messageId).transfer).toMatchObject({ state: "transferring", stage: "waiting", transferred: cut, size });
    expect(bob.groups.files!.stillComing()).toBe(size - cut);
    t.world.reopen(alice);
    await t.world.until(() => t.done(bob, id, messageId), 5 * 60_000);
    expect(sha(t.got(bob, id, messageId).bytes!)).toBe(meta.d);
  });

  it("a holder serving bad bytes then stalling does not get the next holder blamed", async () => {
    const t = new FilesWorld();
    const { peers: [alice, bob, carol], id } = await t.mesh(["alice", "bob", "carol"]);
    carol.online = false;
    await t.world.run(2_000);
    const size = 600_000, cut = 256 * 1024;
    const { messageId, meta } = await t.send(alice, id, pattern(size, 11));
    await t.world.until(() => t.done(bob, id, messageId), 60_000);
    // Alice's first byte goes bad, then her bytes to Carol stop past the first 256 KiB.
    t.files.get(alice)!.store.corrupt = true;
    t.hold = (from, to, frame) => from === alice && to === carol && frame.t === "pf-data" && (frame.offset as number) >= cut;
    t.world.reopen(carol);
    await t.world.until(() => t.done(carol, id, messageId), 10 * 60_000);
    expect(sha(t.got(carol, id, messageId).bytes!)).toBe(meta.d);
    // Bob's tail on Alice's bad prefix failed the check: Bob was asked again from 0, never refused as damaged twice.
    const toBob = t.seen.filter(s => s.from === "carol" && s.to === "bob" && s.frame.t === "pf-accept").map(s => s.frame.offset);
    expect(toBob).toEqual([cut, 0]);
  });

  it("a holder that served damaged bytes is not asked again however often it says it holds the file", async () => {
    const t = new FilesWorld();
    const { peers: [alice, bob, carol], id } = await t.mesh(["alice", "bob", "carol"]);
    carol.online = false;
    await t.world.run(2_000);
    const size = 200_000;
    const { messageId } = await t.send(alice, id, pattern(size, 12));
    await t.world.until(() => t.done(bob, id, messageId), 60_000);
    alice.online = false;
    t.files.get(bob)!.store.corrupt = true;
    t.world.reopen(carol);
    const damaged = () => t.seen.filter(s => s.from === "carol" && s.to === "bob" && s.frame.t === "pf-refuse" && s.frame.why === "damaged").length;
    await t.world.until(() => damaged() === 1, 5 * 60_000);
    for (let i = 0; i < 30; i++) { t.say(bob, carol, id, { t: "group-have", g: id, ids: [messageId] }); await t.world.run(2_000); }
    expect(damaged()).toBe(1);
    const data = t.seen.filter(s => s.from === "bob" && s.to === "carol" && s.frame.t === "pf-data").length;
    expect(data * 16 * 1024).toBeLessThanOrEqual(2 * size);
  });

  it("a holder whose damaged bytes come in two parts, the first stalled, is not asked for the file again and again", async () => {
    const t = new FilesWorld();
    const { peers: [alice, bob, carol], id } = await t.mesh(["alice", "bob", "carol"]);
    carol.online = false;
    await t.world.run(2_000);
    const size = 600_000, cut = 256 * 1024;
    const { messageId } = await t.send(alice, id, pattern(size, 13));
    await t.world.until(() => t.done(bob, id, messageId), 60_000);
    alice.online = false;
    // Bob's copy is bad, and what he serves from 0 stops past the first 256 KiB; what he serves from there comes whole.
    t.files.get(bob)!.store.corrupt = true;
    const from = new Map<unknown, unknown>();
    t.hold = (sender, to, frame) => {
      if (sender === carol && frame.t === "pf-accept") from.set(frame.id, frame.offset);
      return sender === bob && to === carol && frame.t === "pf-data" && from.get(frame.id) === 0 && (frame.offset as number) >= cut;
    };
    t.world.reopen(carol);
    await t.world.run(10 * GROUP_FILE_LIMITS.wantWaitMs);
    const damaged = t.seen.filter(s => s.from === "carol" && s.to === "bob" && s.frame.t === "pf-refuse" && s.frame.why === "damaged").length;
    expect(damaged).toBe(1);
    expect(t.seen.filter(s => s.from === "carol" && s.to === "bob" && s.frame.t === "pf-accept").length).toBe(2);
  });

  it("a holder whose damaged bytes come only as the end of a transfer it took over from a slow holder is not let go on from another's bytes again", { timeout: 300_000 }, async () => {
    const t = new FilesWorld();
    const { peers: [alice, bob, carol, mallory], id } = await t.mesh(["alice", "bob", "carol", "mallory"]);
    for (const p of [bob, carol, mallory]) t.files.get(p)!.settings.autoDownloads = false;
    const size = 2 * 1024 * 1024;
    const { messageId, meta } = await t.send(alice, id, pattern(size, 16));
    await t.world.until(() => [bob, carol, mallory].every(p => !!t.got(p, id, messageId).message?.file), 60_000);
    for (const p of [carol, mallory]) await p.groups.downloadFile(t.got(p, id, messageId).message!.file!.id);
    await t.world.until(() => t.done(carol, id, messageId) && t.done(mallory, id, messageId), 60_000);
    // Mallory's copy is bad near its end; she answers busy while Bob has nothing stored (so she never serves it from 0),
    // and says she holds it every 3 s. Carol's upload is slow: what Bob confirms to her goes once every 3 s.
    const malloryFile = t.got(mallory, id, messageId).message!.file!.id;
    t.files.get(mallory)!.store.bytes.get(malloryFile)![size - 100] ^= 0xff;
    const bobFile = t.got(bob, id, messageId).message!.file!.id, bobStore = t.files.get(bob)!.store;
    const held: { from: Peer; to: Peer; frame: Record<string, unknown> }[] = [];
    let dodges = 0, releasing = false;
    t.world.drop = (from, to, frame) => {
      t.seen.push({ from: from.name, to: to.name, frame });
      if (from === bob && to === mallory && frame.t === "group-want" && !bobStore.bytes.get(bobFile)?.length) { dodges++; return true; }
      if (releasing || to !== carol || (frame.t !== "pf-accept" && frame.t !== "pf-got")) return false;
      held.push({ from, to, frame });
      return true;
    };
    alice.online = false;
    await t.world.run(3_000);
    await bob.groups.downloadFile(bobFile);
    const fromMallory = () => t.seen.filter(s => s.from === "mallory" && s.to === "bob" && s.frame.t === "pf-data").length * 16 * 1024;
    let answered = 0;
    for (let step = 1; step <= 300 && !t.done(bob, id, messageId); step++) {
      await t.world.run(1_000);
      for (; answered < dodges; answered++) t.say(mallory, bob, id, { t: "group-want-no", g: id, id: messageId, why: "busy" });
      if (step % 3 === 0) t.say(mallory, bob, id, { t: "group-have", g: id, ids: [messageId] });
      if (step % 3 === 0) {
        releasing = true;
        for (const h of held.splice(0)) t.world.sendFiles(h.from, h.from.host.edges(id).get(t.key(h.to, id))!, h.frame);
        releasing = false;
      }
    }
    expect(t.done(bob, id, messageId)).toBe(true);
    expect(sha(t.got(bob, id, messageId).bytes!)).toBe(meta.d);
    // At most the one tail Mallory took over before her bytes were seen to fail.
    expect(fromMallory()).toBeLessThanOrEqual(size);
  });

  it(`a member's group-have is taken at most ${GROUP_FILE_LIMITS.haveFramesTaken} times in ${GROUP_FILE_LIMITS.haveWindowMs / 1000} seconds on an edge`, async () => {
    const t = new FilesWorld();
    const { peers: [alice, bob, carol], id } = await t.mesh(["alice", "bob", "carol"]);
    t.files.get(bob)!.settings.autoDownloads = false;
    t.hold = (from, to, frame) => from === alice && to === carol && frame.t === "pf-offer";
    const { messageId } = await t.send(alice, id, pattern(20_000, 14));
    await t.world.until(() => !!t.got(bob, id, messageId).message?.file && t.seen.some(s => s.from === "carol" && s.to === "alice" && s.frame.t === "group-want"), 60_000);
    alice.online = false;
    const asked = () => t.seen.filter(s => s.from === "carol" && s.to === "bob" && s.frame.t === "group-want").length;
    await t.world.until(() => asked() === 1 && t.got(carol, id, messageId).transfer?.wait === "nobody", 5 * 60_000);
    // Bob says he holds it, again and again, and answers `gone` each time he is asked.
    for (let i = 0; i < 50; i++) { t.say(bob, carol, id, { t: "group-have", g: id, ids: [messageId] }); await t.world.run(100, 100); }
    expect(asked()).toBeLessThanOrEqual(1 + GROUP_FILE_LIMITS.haveFramesTaken);
  });

  it(`a member's group-want is taken at most ${GROUP_FILE_LIMITS.wantFramesTaken} times in ${GROUP_FILE_LIMITS.wantWindowMs / 1000} seconds on an edge, the rest looked up nowhere`, async () => {
    const t = new FilesWorld();
    const { peers: [alice, bob, carol], id } = await t.mesh(["alice", "bob", "carol"]);
    const { messageId } = await t.send(alice, id, pattern(2_000, 50));
    await t.world.until(() => t.done(bob, id, messageId) && t.done(carol, id, messageId), 60_000);
    // What Bob looks up for a want: who could read its message.
    const desk = (bob.groups as unknown as { files: { deps: { membership(groupId: string): unknown } } }).files;
    const membership = desk.deps.membership;
    let lookups = 0;
    desk.deps.membership = groupId => { lookups++; return membership(groupId); };
    // What it looks up in a second with no want.
    await t.world.run(1000, 1000);
    const idle = lookups;
    lookups = 0;
    const answered = () => t.seen.filter(s => s.from === "bob" && s.to === "carol" && (s.frame.t === "group-want-no" || s.frame.t === "pf-offer")).length;
    const before = answered();
    // Carol asks Bob for it 300 times at once.
    for (let i = 0; i < 300; i++) t.say(carol, bob, id, { t: "group-want", g: id, id: messageId });
    await t.world.run(1000, 1000);
    expect(lookups - idle).toBeLessThanOrEqual(GROUP_FILE_LIMITS.wantFramesTaken);
    expect(answered() - before).toBe(GROUP_FILE_LIMITS.wantFramesTaken);
    // Once the window is past, she is heard again.
    await t.world.run(GROUP_FILE_LIMITS.wantWindowMs, 1000);
    t.say(carol, bob, id, { t: "group-want", g: id, id: messageId });
    await t.world.run(1000, 1000);
    expect(answered() - before).toBe(GROUP_FILE_LIMITS.wantFramesTaken + 1);
  });

  it("a member asking another for more files than its wants' pace sends them at that pace, and each is answered once", async () => {
    Object.assign(limits, { wantFrames: 4, wantFramesTaken: 8 });
    const t = new FilesWorld();
    const { peers: [alice, bob, carol], id } = await t.mesh(["alice", "bob", "carol"]);
    for (const p of [bob, carol]) t.files.get(p)!.settings.autoDownloads = false;
    const ids: string[] = [];
    for (let i = 0; i < 20; i++) { ids.push((await t.send(alice, id, pattern(1000, 60 + i))).messageId); await t.world.run(60_000 / GROUP_FILE_LIMITS.announcePerMinute + 1000); }
    await t.world.until(() => ids.every(m => !!t.got(carol, id, m).message?.file), 60_000);
    // When each of Carol's wants left for Bob.
    const at: number[] = [];
    t.hold = (from, to, frame) => { if (from === carol && to === bob && frame.t === "group-want") at.push(t.world.now); return false; };
    const asked = (messageId: string) => t.seen.filter(s => s.from === "carol" && s.to === "bob" && s.frame.t === "group-want" && s.frame.id === messageId).length;
    const answered = (messageId: string) => t.seen.filter(s => s.from === "bob" && s.to === "carol" && s.frame.t === "group-want-no" && s.frame.id === messageId).length;
    // Alice is away: Carol asks Bob for all 20 at once, who does not hold them and says so.
    alice.online = false;
    for (const m of ids) await carol.groups.downloadFile(t.got(carol, id, m).message!.file!.id);
    await t.world.until(() => ids.every(m => answered(m) === 1 && t.got(carol, id, m).transfer?.wait === "nobody"), 5 * 60_000, 1000,
      () => JSON.stringify(ids.map(m => [asked(m), answered(m)])));
    expect(ids.map(asked)).toEqual(ids.map(() => 1));
    expect(Math.max(...at.map(a => at.filter(b => b >= a && b - a < GROUP_FILE_LIMITS.wantWindowMs).length))).toBeLessThanOrEqual(GROUP_FILE_LIMITS.wantFrames);
  });

  it("a member's group-have sent at its pace is taken also when one of its frames comes late, and who said gone is asked again", async () => {
    const t = new FilesWorld();
    const { peers: [alice, bob, carol], id } = await t.mesh(["alice", "bob", "carol"]);
    for (const p of [bob, carol]) t.files.get(p)!.settings.autoDownloads = false;
    const sent = [];
    // At the pace a member may announce them.
    for (let i = 0; i <= GROUP_FILE_LIMITS.haveFrames; i++) { sent.push(await t.send(alice, id, pattern(1000, 40 + i))); await t.world.run(60_000 / GROUP_FILE_LIMITS.announcePerMinute + 1000); }
    const ids = sent.map(s => s.messageId);
    const asked = (messageId: string) => t.seen.filter(s => s.from === "carol" && s.to === "bob" && s.frame.t === "group-want" && s.frame.id === messageId).length;
    await t.world.until(() => ids.every(m => !!t.got(carol, id, m).message?.file), 60_000);
    // Alice is away: Carol asks Bob for each, who does not hold them yet and says so.
    alice.online = false;
    for (const m of ids) await carol.groups.downloadFile(t.got(carol, id, m).message!.file!.id);
    await t.world.until(() => ids.every(m => asked(m) === 1 && t.got(carol, id, m).transfer?.wait === "nobody"), 5 * 60_000, 1000, () => JSON.stringify(ids.map(m => [asked(m), t.got(carol, id, m).transfer])));
    // Bob comes to hold them one a second and says so, as his window lets him: 11 frames in 11 seconds. His first one
    // comes a second late, with his second.
    await t.world.run(1000);
    for (const messageId of ids) {
      t.say(bob, carol, id, { t: "group-have", g: id, ids: [messageId] });
      if (messageId !== ids[0]) await t.world.run(1000);
    }
    expect(ids.filter(m => asked(m) < 2)).toEqual([]);
  });

  it("a member that keeps saying it holds a file it does not hold does not keep the holder left from being asked again", async () => {
    const t = new FilesWorld();
    const { peers: [alice, bob, mallory], id } = await t.mesh(["alice", "bob", "mallory"]);
    for (const p of [bob, mallory]) t.files.get(p)!.settings.autoDownloads = false;
    const size = 600_000, cut = 256 * 1024;
    // Alice's bytes to Bob stop past the first 256 KiB for a while, as when her upload pauses: Bob leaves her.
    let paused = true;
    t.hold = (from, to, frame) => paused && from === alice && to === bob && frame.t === "pf-data" && (frame.offset as number) >= cut;
    const { messageId, meta } = await t.send(alice, id, pattern(size, 15));
    await t.world.until(() => !!t.got(bob, id, messageId).message?.file && !!t.got(mallory, id, messageId).message?.file, 60_000);
    await bob.groups.downloadFile(t.got(bob, id, messageId).message!.file!.id);
    const resumed = t.world.now + 2 * GROUP_FILE_LIMITS.wantWaitMs;
    // Mallory says she holds it every 10 s, and answers `gone` each time she is asked.
    for (let i = 0; i < 60 && !t.done(bob, id, messageId); i++) {
      if (t.world.now >= resumed) paused = false;
      t.say(mallory, bob, id, { t: "group-have", g: id, ids: [messageId] });
      await t.world.run(10_000);
    }
    expect(t.done(bob, id, messageId)).toBe(true);
    expect(sha(t.got(bob, id, messageId).bytes!)).toBe(meta.d);
  });

  /**
   * Alice's file held by Carol and Mallory, both heard by Bob (Mallory last, so asked first), Alice away; Mallory's app
   * offers Bob the file and sends its bytes only as `trickle` does, one at a time. `carolHeard` false: Carol's word that
   * she holds it never reaches Bob, so she is no holder he could leave Mallory for while she serves (`leaveSlow`), only a
   * member in reach he asks once Mallory stalls.
   */
  async function slowHolder(carolHeard = true) {
    const t = new FilesWorld();
    const { peers: [alice, bob, carol, mallory], id } = await t.mesh(["alice", "bob", "carol", "mallory"]);
    t.files.get(bob)!.settings.autoDownloads = false;
    const unheard = (from: Peer, to: Peer, frame: Record<string, unknown>) => !carolHeard && from === carol && to === bob && frame.t === "group-have";
    t.hold = unheard;
    const { messageId, meta } = await t.send(alice, id, pattern(64 * 1024, 21));
    await t.world.until(() => t.done(carol, id, messageId) && t.done(mallory, id, messageId), 60_000);
    // Their own `group-have`s first, then the order this test wants.
    await t.world.run(15_000);
    if (carolHeard) t.say(carol, bob, id, { t: "group-have", g: id, ids: [messageId] });
    t.say(mallory, bob, id, { t: "group-have", g: id, ids: [messageId] });
    t.hold = (from, to, frame) => unheard(from, to, frame) || (from === mallory && to === bob && (frame.t === "pf-data" || frame.t === "pf-sum") && !frame.slow);
    alice.online = false;
    await t.world.run(3_000);
    const fileId = t.got(bob, id, messageId).message!.file!.id;
    const bytes = pattern(64 * 1024, 21), trickled = new Map<string, number>();
    const trickle = () => {
      const offer = t.seen.findLast(s => s.from === "mallory" && s.to === "bob" && s.frame.t === "pf-offer");
      const accept = offer && t.seen.find(s => s.from === "bob" && s.to === "mallory" && s.frame.t === "pf-accept" && s.frame.id === offer.frame.id);
      if (!accept) return;
      const wire = accept.frame.id as string, at = trickled.get(wire) ?? (accept.frame.offset as number);
      trickled.set(wire, at + 1);
      t.world.sendFiles(mallory, mallory.host.edges(id).get(t.key(bob, id))!, { t: "pf-data", id: wire, offset: at, data: Buffer.from(bytes.subarray(at, at + 1)).toString("base64url"), slow: 1 });
    };
    const wants = () => t.seen.filter(s => s.from === "bob" && s.frame.t === "group-want").map(s => s.to);
    return { t, id, bob, messageId, meta, fileId, trickle, wants };
  }

  it("a holder that sends a byte now and then is left as one that stalls, and the next holder goes on from what came", async () => {
    const { t, id, bob, messageId, meta, fileId, trickle, wants } = await slowHolder(false);
    await bob.groups.downloadFile(fileId);
    for (let i = 0; i < 12 && !t.done(bob, id, messageId); i++) { await t.world.run(25_000); trickle(); }
    expect(t.done(bob, id, messageId)).toBe(true);
    expect(sha(t.got(bob, id, messageId).bytes!)).toBe(meta.d);
    expect(wants()).toEqual(["mallory", "carol"]);
    // The bytes Mallory sent stay: Carol goes on from them.
    expect(t.seen.find(s => s.from === "bob" && s.to === "carol" && s.frame.t === "pf-accept")!.frame.offset).toBeGreaterThan(0);
  });

  it("Pause then Resume asks another holder before the one the transfer was paused on", async () => {
    const { t, id, bob, messageId, meta, fileId, trickle, wants } = await slowHolder();
    await bob.groups.downloadFile(fileId);
    await t.world.until(() => t.seen.some(s => s.from === "bob" && s.to === "mallory" && s.frame.t === "pf-accept"), 10_000);
    trickle();
    // Paused before Bob sees Mallory slow (`slowAfterMs`) and leaves her for Carol himself.
    await t.world.run(GROUP_FILE_LIMITS.slowAfterMs - 2_000);
    await bob.groups.haltFile(fileId, true);
    await t.world.run(1_000);
    await bob.groups.downloadFile(fileId);
    await t.world.until(() => t.done(bob, id, messageId), 20_000);
    expect(sha(t.got(bob, id, messageId).bytes!)).toBe(meta.d);
    expect(wants()).toEqual(["mallory", "carol"]);
  });

  it("an offer nobody asked for is refused, and nothing is stored", async () => {
    const t = new FilesWorld();
    const { peers: [alice, bob], id } = await t.mesh(["alice", "bob"]);
    t.files.get(bob)!.settings.autoDownloads = false;
    const { messageId, meta } = await t.send(alice, id, pattern(50_000));
    await t.world.run(3_000);
    expect(t.got(bob, id, messageId).transfer).toMatchObject({ state: "transferring", stage: "asking" });
    // Alice pushes the file at Bob without his asking: refused, whatever message it names.
    const edge = alice.host.edges(id).get(t.key(bob, id))!;
    t.world.sendFiles(alice, edge, { t: "pf-offer", id: "pushed-file-0001", name: meta.name, mime: meta.mime, size: meta.size, ts: Date.now(), gm: messageId });
    await t.world.run(2_000);
    expect(t.seen.some(s => s.from === "bob" && s.frame.t === "pf-refuse" && s.frame.id === "pushed-file-0001" && s.frame.why === "invalid")).toBe(true);
    expect(t.got(bob, id, messageId).bytes).toBeUndefined();
    expect(t.got(bob, id, messageId).transfer).toMatchObject({ stage: "asking" });
  });

  it("a holder keeps the records of an edge's last few ended transfers only, however many it offered", async () => {
    const t = new FilesWorld();
    const { peers: [alice, bob], id } = await t.mesh(["alice", "bob"]);
    const { messageId } = await t.send(alice, id, pattern(4_096));
    await t.world.until(() => t.done(bob, id, messageId), 60_000);
    const records = (p: Peer) => [...(p.groups.files as unknown as { edgesById: Map<string, { files: { records(): { state: string }[] } }> }).edgesById.values()].flatMap(e => e.files.records());
    const offers = () => t.seen.filter(s => s.from === "alice" && s.frame.t === "pf-offer").length;
    const refusals = () => t.seen.filter(s => s.from === "bob" && s.frame.t === "pf-refuse").length;
    // Bob asks for the file again and again; his app holds it, so each offer is refused there.
    for (let i = 0; i < 40; i++) {
      t.say(bob, alice, id, { t: "group-want", g: id, id: messageId });
      await t.world.until(() => refusals() === i + 1, 10_000);
    }
    expect(offers()).toBe(41);
    expect(records(alice).length).toBeLessThanOrEqual(8);
    expect(records(bob).length).toBeLessThanOrEqual(8);
    expect(serving(alice)).toEqual([]);
    // The file is still served to whoever asks.
    t.say(bob, alice, id, { t: "group-want", g: id, id: messageId });
    await t.world.until(() => offers() === 42, 10_000);
  });

  it("a member let in after the announcement is refused it", async () => {
    const t = new FilesWorld();
    const { peers: [alice, bob], id } = await t.mesh(["alice", "bob"]);
    const { messageId } = await t.send(alice, id, pattern(20_000));
    await t.world.until(() => t.done(bob, id, messageId), 60_000);
    const dave = t.add("dave");
    await dave.groups.joinByLink(await alice.groups.enableLink(id));
    await t.world.until(() => t.world.view(alice, id)!.members.length === 3 && t.world.view(dave, id)?.members.every(m => m.online) === true, 20 * 60_000);
    // Dave never saw the message; naming it, he is refused by whoever he asks.
    for (const holder of [alice, bob]) t.say(dave, holder, id, { t: "group-want", g: id, id: messageId });
    await t.world.run(2_000);
    const answers = t.seen.filter(s => s.to === "dave" && (s.frame.t === "group-want-no" || s.frame.t === "pf-offer"));
    expect(answers.map(s => [s.from, s.frame.t, s.frame.why]).sort()).toEqual([["alice", "group-want-no", "refused"], ["bob", "group-want-no", "refused"]]);
  });

  it("a member let in after the announcement is refused it by every holder, the author's clock ahead of the admin's", async () => {
    const t = new FilesWorld();
    const { peers: [alice, bob, carol], id } = await t.mesh(["alice", "bob", "carol"]);
    // Bob's device clock is two minutes ahead: his announcement is dated after the add that lets Dave in a moment later.
    bob.clock = 120_000;
    const wall = Date.now;
    Date.now = () => wall() + 120_000;
    const { messageId } = await t.send(bob, id, pattern(20_000)).finally(() => { Date.now = wall; });
    await t.world.until(() => t.done(alice, id, messageId) && t.done(carol, id, messageId), 60_000);
    const dave = t.add("dave");
    await dave.groups.joinByLink(await alice.groups.enableLink(id));
    await t.world.until(() => t.world.view(alice, id)!.members.length === 4 && t.world.view(dave, id)?.members.every(m => m.online) === true, 20 * 60_000);
    for (const holder of [alice, bob, carol]) t.say(dave, holder, id, { t: "group-want", g: id, id: messageId });
    await t.world.run(2_000);
    const answers = t.seen.filter(s => s.to === "dave" && (s.frame.t === "group-want-no" || s.frame.t === "pf-offer"));
    expect(answers.map(s => [s.from, s.frame.t, s.frame.why]).sort()).toEqual(["alice", "bob", "carol"].map(from => [from, "group-want-no", "refused"]));
  });

  it("a file sent while its author was behind on the chain reaches the member let in meanwhile, who read it said again", async () => {
    const t = new FilesWorld(RELAY_NETWORK);
    const { peers: [alice, bob, carol], id } = await t.mesh(["alice", "bob", "carol"]);
    // Carol's app closes; Xena is let in meanwhile.
    carol.online = false;
    await t.world.run(2_000);
    const xena = t.add("xena");
    await xena.groups.joinByLink(await alice.groups.enableLink(id));
    await t.world.until(() => t.world.member(xena, id) && t.world.view(alice, id)!.members.length === 4, 10 * 60_000);
    await t.world.run(1_000);
    // Carol's app opens again and sends a file at once: no edge is up, and she still believes the group is three.
    await t.restart(carol);
    expect(t.world.view(carol, id)!.members).toHaveLength(3);
    const { messageId, meta } = await t.send(carol, id, pattern(40_000, 9));
    // Said again under the epoch Xena is in, the announcement reaches her under its first id, and so do the bytes.
    await t.world.until(() => !!t.got(xena, id, messageId).message, 240_000);
    await t.world.until(() => t.done(xena, id, messageId), 240_000);
    expect(sha(t.got(xena, id, messageId).bytes!)).toBe(meta.d);
    expect(t.seen.filter(s => s.to === "xena" && s.frame.t === "group-want-no" && s.frame.why === "refused")).toEqual([]);
    await t.world.until(() => t.done(bob, id, messageId), 60_000);
    // Bob read the first, and the copy reached him too, under Xena's epoch: he serves her as well.
    const epoch = Number(messageId.split(":")[1]);
    await t.world.until(() => (t.files.get(bob)!.store.records.get(t.got(bob, id, messageId).message!.file!.id)!.group!.arrived ?? 0) > epoch, 60_000);
    const offered = t.seen.filter(s => s.from === "bob" && s.to === "xena" && s.frame.t === "pf-offer").length;
    t.say(xena, bob, id, { t: "group-want", g: id, id: messageId });
    await t.world.until(() => t.seen.filter(s => s.from === "bob" && s.to === "xena" && s.frame.t === "pf-offer").length > offered, 10_000);
  });

  it("serving is busy when turned off, past one transfer per member, and past the day's bytes", async () => {
    const t = new FilesWorld();
    const { peers: [alice, bob, carol], id } = await t.mesh(["alice", "bob", "carol"]);
    for (const p of [bob, carol]) t.files.get(p)!.settings.autoDownloads = false;
    const one = await t.send(alice, id, pattern(100_000, 1)), two = await t.send(alice, id, pattern(100_000, 2));
    await t.world.run(2_000);
    const answers = (to: string) => t.seen.filter(s => s.from === "alice" && s.to === to && (s.frame.t === "group-want-no" || s.frame.t === "pf-offer")).map(s => s.frame.t === "pf-offer" ? "offer" : s.frame.why);
    // Serving turned off: busy.
    t.files.get(alice)!.settings.serveFiles = false;
    t.say(bob, alice, id, { t: "group-want", g: id, id: one.messageId });
    await t.world.run(1_000);
    expect(answers("bob")).toEqual(["busy"]);
    t.files.get(alice)!.settings.serveFiles = true;
    // Two at once from one member, the first offer still on its way: the second waits its turn.
    t.hold = (_from, _to, frame) => frame.t === "pf-offer";
    t.say(bob, alice, id, { t: "group-want", g: id, id: one.messageId });
    t.say(bob, alice, id, { t: "group-want", g: id, id: two.messageId });
    await t.world.run(1_000);
    expect(answers("bob")).toEqual(["busy", "offer", "busy"]);
    // That offer answers no want of Bob's app: refused there. Bob then downloads the first file, 100 kB served today.
    t.release(id);
    await t.world.run(1_000);
    await bob.groups.downloadFile(t.got(bob, id, one.messageId).message!.file!.id);
    await t.world.until(() => t.done(bob, id, one.messageId), 60_000);
    // Another 100 kB would pass a day of 150 kB.
    limits.serveBytesPerDay = 150_000;
    t.say(carol, alice, id, { t: "group-want", g: id, id: two.messageId });
    await t.world.run(1_000);
    expect(answers("carol")).toEqual(["day"]);
  });

  it(`a member's app sends at most ${GROUP_FILE_LIMITS.announceTaken} files in ${GROUP_FILE_LIMITS.announceWindowMs / 60_000} minutes, so every one it sends reaches the others as a file`, async () => {
    const t = new FilesWorld();
    const { peers: [alice, bob], id } = await t.mesh(["alice", "bob"]);
    t.files.get(bob)!.settings.autoDownloads = false;
    const store = t.files.get(alice)!.store, sent: string[] = [], refused: string[] = [];
    // 7.5 a minute, within the minute's pace: the window of 10 minutes is what stops the 31st.
    for (let i = 0; i < GROUP_FILE_LIMITS.announceTaken + 2; i++) {
      const bytes = pattern(1_000 + i, i), fileId = groupFileId(id, "out");
      const meta: GroupFileMeta = { name: `n${i}.txt`, mime: "text/plain", size: bytes.length, d: sha(bytes) };
      store.bytes.set(fileId, bytes);
      await store.put({ id: fileId, linkId: `group:${id}`, direction: "out", digest: meta.d, createdAt: t.world.now, metadata: { name: meta.name, size: meta.size, mime: meta.mime, timestamp: t.world.now } });
      const r = await alice.groups.sendFile(id, groupFileFallback(meta), meta, fileId);
      if (r.error) refused.push(r.error); else sent.push(r.messageId!);
      await t.world.run(8_000);
    }
    expect(sent).toHaveLength(GROUP_FILE_LIMITS.announceTaken);
    expect(refused[0]).toMatch(/^You sent many files to this group just now\. Wait \d+ minutes\.$/);
    await t.world.run(5_000);
    expect(sent.filter(m => !t.got(bob, id, m).message?.file)).toEqual([]);
  });

  it(`a member back from away keeps every file one member sent meanwhile: past ${GROUP_FILE_LIMITS.announceTaken} they wait for a Download`, async () => {
    const t = new FilesWorld();
    const { peers: [alice, bob, carol], id } = await t.mesh(["alice", "bob", "carol"]);
    carol.online = false;
    await t.world.run(2_000);
    // 2.4 a minute for 15 minutes: a pace Alice's own app allows, and Bob gets every one as a file.
    const count = GROUP_FILE_LIMITS.announceTaken + 6, sent: { messageId: string; meta: GroupFileMeta }[] = [];
    for (let i = 0; i < count; i++) {
      sent.push(await t.send(alice, id, pattern(1_000 + i, i), { name: `photo-${i}.jpg`, mime: "image/jpeg" }));
      await t.world.run(25_000);
    }
    await t.world.until(() => sent.every(s => t.done(bob, id, s.messageId)), 60_000);
    // Carol's catch-up brings them together: what one member's announcements may make her app fetch by itself stays bounded.
    t.world.reopen(carol);
    await t.world.until(() => sent.every(s => t.got(carol, id, s.messageId).message), 5 * 60_000);
    await t.world.run(5 * 60_000);
    const got = sent.map(s => t.got(carol, id, s.messageId));
    expect(got.filter(g => !g.message!.file).map(g => g.message!.text)).toEqual([]);
    expect(got.filter(g => g.transfer?.state === "done")).toHaveLength(GROUP_FILE_LIMITS.announceTaken);
    const waiting = sent.filter(s => t.got(carol, id, s.messageId).transfer?.state !== "done");
    for (const s of waiting) {
      expect(t.got(carol, id, s.messageId)).toMatchObject({ message: { text: fileMessageText(s.meta) }, transfer: { state: "transferring", stage: "asking" }, bytes: undefined });
    }
    // Nobody was asked for them; their person asks, and they come.
    expect(t.seen.filter(s => s.from === "carol" && s.frame.t === "group-want")).toHaveLength(GROUP_FILE_LIMITS.announceTaken);
    for (const s of waiting) await carol.groups.downloadFile(t.got(carol, id, s.messageId).message!.file!.id);
    await t.world.until(() => sent.every(s => t.done(carol, id, s.messageId)), 5 * 60_000);
    for (const s of waiting) expect(sha(t.got(carol, id, s.messageId).bytes!)).toBe(s.meta.d);
    // After a restart they are still files.
    await t.restart(carol);
    expect(sent.filter(s => !t.got(carol, id, s.messageId).message?.file)).toEqual([]);
  });

  it("a member refused as busy is told when the holder's slot frees, and asks it again before the round is over", async () => {
    const t = new FilesWorld();
    const { peers: [alice, bob, carol], id } = await t.mesh(["alice", "bob", "carol"]);
    // Alice serves one at a time; Bob and Carol serve nobody, so whoever she turns away has only her to ask.
    limits.serveAtOnce = 1;
    for (const p of [bob, carol]) t.files.get(p)!.settings.serveFiles = false;
    const start = t.world.now;
    const { messageId, meta } = await t.send(alice, id, pattern(100_000, 13));
    await t.world.until(() => t.done(bob, id, messageId) && t.done(carol, id, messageId), 60_000, 500);
    const refusals = t.seen.filter(s => s.from === "alice" && s.frame.t === "group-want-no" && s.frame.why === "busy");
    const refused = refusals[0].to;
    expect(refusals.every(s => s.to === refused)).toBe(true);
    // Asked again once her slot freed (her next group-have to that edge), not after the 30 s round.
    expect(t.world.now - start).toBeLessThan(GROUP_FILE_LIMITS.wantWaitMs - 10_000);
    const told = t.seen.slice(t.seen.indexOf(refusals.at(-1)!)).some(s => s.from === "alice" && s.to === refused && s.frame.t === "group-have" && (s.frame.ids as string[]).includes(messageId));
    expect(told).toBe(true);
    expect(sha(t.got(refused === "bob" ? bob : carol, id, messageId).bytes!)).toBe(meta.d);
  });

  it("members the author turns away as busy wait for a holder's word, and do not ask members never heard of as holders", async () => {
    const t = new FilesWorld();
    const { peers: [alice, ...others], id } = await t.mesh(Array.from({ length: 10 }, (_, i) => `m${i}`));
    const { messageId, meta } = await t.send(alice, id, pattern(100_000, 5));
    await t.world.until(() => others.every(p => t.done(p, id, messageId)), 60_000, 500);
    const wants = t.seen.filter(s => s.frame.t === "group-want");
    const gone = t.seen.filter(s => s.frame.t === "group-want-no" && s.frame.why === "gone");
    // Each of the 9 copies costs its ask of the author, an ask again when a place frees, and few others: before, each
    // member turned away asked every other member, and nearly all of them answered gone.
    expect(wants.length).toBeLessThanOrEqual(3 * others.length);
    expect(gone.length).toBeLessThanOrEqual(others.length);
    for (const p of others) expect(sha(t.got(p, id, messageId).bytes!)).toBe(meta.d);
  });

  it.each([false, true])("a member served slowly leaves its holder for one that says it is free (slow upload: %s)", async slow => {
    const t = new FilesWorld();
    const { peers: [alice, ...others], id } = await t.mesh(["alice", "phone1", "phone2", "phone3", "fast1", "fast2", "fast3", "fast4"]);
    const phones = others.slice(0, 3), fast = others.slice(3);
    for (const p of others) t.files.get(p)!.settings.autoDownloads = false;
    // A phone's slow upload: what its askers confirm to it (pf-accept, pf-got) goes once every 12 s, so it serves about
    // 1/12 of what the others do; what it fetches is not slowed.
    const held: { from: Peer; to: Peer; frame: Record<string, unknown> }[] = [];
    let releasing = false;
    const seen = t.world.drop!;
    t.world.drop = (from, to, frame) => {
      if (seen(from, to, frame)) return true;
      if (!slow || releasing || !phones.includes(to) || (frame.t !== "pf-accept" && frame.t !== "pf-got")) return false;
      held.push({ from, to, frame });
      return true;
    };
    const release = () => {
      releasing = true;
      for (const { from, to, frame } of held.splice(0)) t.world.sendFiles(from, from.host.edges(id).get(t.key(to, id))!, frame);
      releasing = false;
    };
    const settled = async () => { for (let i = 0; i < 40; i++) await t.world.settle(); };
    const { messageId, meta } = await t.send(alice, id, pattern(4 * 1024 * 1024, 7));
    await t.world.until(() => others.every(p => !!t.got(p, id, messageId).message?.file), 60_000);
    const start = t.world.now;
    // The phones ask first and take the author's three places; the fast four are turned away as busy, and hear of the
    // phones as holders when they are done, as soon as of the author's places freeing.
    for (const p of phones) await p.groups.downloadFile(t.got(p, id, messageId).message!.file!.id);
    await t.world.run(1_000);
    for (const p of fast) await p.groups.downloadFile(t.got(p, id, messageId).message!.file!.id);
    let step = 0;
    while (!fast.every(p => t.done(p, id, messageId)) && t.world.now - start < 10 * 60_000) {
      await t.world.run(1_000);
      // What each member's app has to say goes within the second: an edge moves a window of bytes a second.
      await settled();
      if (++step % 12 === 0) { release(); await settled(); }
    }
    // A transfer from the author takes 5-7 s: the phones, then three of the fast four. The fourth, turned away again,
    // takes a phone, and leaves it once it is seen slow for one said free since (another phone, then the author or a
    // fast member done). Before, it stayed with the first phone for the whole file (61 s).
    expect((t.world.now - start) / 1000).toBeLessThan(30);
    for (const p of others) expect(sha(t.got(p, id, messageId).bytes!)).toBe(meta.d);
  });

  it.each([false, true])("a member served slowly leaves its holder for a free one it knew of before the offer (the slow one heard last: %s)", async phoneLast => {
    const t = new FilesWorld();
    const { peers: [alice, bob, phone, carol], id } = await t.mesh(["alice", "bob", "phone", "carol"]);
    for (const p of [bob, phone, carol]) t.files.get(p)!.settings.autoDownloads = false;
    // From when the author is away, the phone's upload is slow, as above.
    let slow = false, releasing = false;
    const held: { from: Peer; to: Peer; frame: Record<string, unknown> }[] = [];
    const seen = t.world.drop!;
    t.world.drop = (from, to, frame) => {
      if (seen(from, to, frame)) return true;
      if (!slow || releasing || to !== phone || (frame.t !== "pf-accept" && frame.t !== "pf-got")) return false;
      held.push({ from, to, frame });
      return true;
    };
    const release = () => {
      releasing = true;
      for (const { from, to, frame } of held.splice(0)) t.world.sendFiles(from, from.host.edges(id).get(t.key(to, id))!, frame);
      releasing = false;
    };
    const settled = async () => { for (let i = 0; i < 40; i++) await t.world.settle(); };
    const { messageId, meta } = await t.send(alice, id, pattern(8 * 1024 * 1024, 7));
    await t.world.until(() => [bob, phone, carol].every(p => !!t.got(p, id, messageId).message?.file), 60_000);
    // Both fetch it from the author, one after the other: the second's group-have is the newest Carol hears, and the one
    // she asks first.
    for (const p of phoneLast ? [bob, phone] : [phone, bob]) {
      await p.groups.downloadFile(t.got(p, id, messageId).message!.file!.id);
      for (let i = 0; i < 120 && !t.done(p, id, messageId); i++) { await t.world.run(1_000); await settled(); }
      expect(t.done(p, id, messageId)).toBe(true);
    }
    await t.world.run(3_000); await settled();
    alice.online = false;
    await t.world.run(3_000); await settled();
    slow = true;
    const start = t.world.now;
    await carol.groups.downloadFile(t.got(carol, id, messageId).message!.file!.id);
    let step = 0;
    while (!t.done(carol, id, messageId) && t.world.now - start < 10 * 60_000) {
      await t.world.run(1_000);
      await settled();
      if (++step % 12 === 0) { release(); await settled(); }
    }
    // Bob, free and in reach all along, serves it in about 13 s. Before, a Carol that took the phone stayed with it for
    // the whole file (120 s): Bob said he holds it before the phone's offer, not while it served.
    expect((t.world.now - start) / 1000).toBeLessThan(20);
    expect(sha(t.got(carol, id, messageId).bytes!)).toBe(meta.d);
  });

  it.each([[4, 30], [12, 45]])("members that ask first and download %ix slower do not keep the author's places from the fast ones that wait", { timeout: 600_000 }, async (every, within) => {
    const t = new FilesWorld();
    const { peers: [alice, ...others], id } = await t.mesh(["alice", "slow1", "slow2", "slow3", "fast1", "fast2", "fast3", "fast4"]);
    const slow = others.slice(0, 3), fast = others.slice(3);
    for (const p of others) t.files.get(p)!.settings.autoDownloads = false;
    // A slow member's link: what it confirms to the author (pf-accept, pf-got) goes once every `every` seconds, so it
    // moves 1/`every` of what the others do.
    const held: { from: Peer; to: Peer; frame: Record<string, unknown> }[] = [];
    let releasing = false;
    const seen = t.world.drop!;
    t.world.drop = (from, to, frame) => {
      if (seen(from, to, frame)) return true;
      if (releasing || !slow.includes(from) || to !== alice || (frame.t !== "pf-accept" && frame.t !== "pf-got")) return false;
      held.push({ from, to, frame });
      return true;
    };
    const release = () => {
      releasing = true;
      for (const { from, to, frame } of held.splice(0)) t.world.sendFiles(from, from.host.edges(id).get(t.key(to, id))!, frame);
      releasing = false;
    };
    const settled = async () => { for (let i = 0; i < 40; i++) await t.world.settle(); };
    const { messageId, meta } = await t.send(alice, id, pattern(8 * 1024 * 1024, 5));
    await t.world.until(() => others.every(p => !!t.got(p, id, messageId).message?.file), 60_000);
    const start = t.world.now;
    // The slow three ask first and take the author's three places; the fast four ask a second later.
    for (const p of slow) await p.groups.downloadFile(t.got(p, id, messageId).message!.file!.id);
    await t.world.run(1_000);
    for (const p of fast) await p.groups.downloadFile(t.got(p, id, messageId).message!.file!.id);
    const doneAt = new Map<Peer, number>();
    let step = 0;
    while (!others.every(p => doneAt.has(p)) && t.world.now - start < 10 * 60_000) {
      await t.world.run(1_000);
      await settled();
      if (++step % every === 0) { release(); await settled(); }
      for (const p of others) if (!doneAt.has(p) && t.done(p, id, messageId)) doneAt.set(p, (t.world.now - start) / 1000);
    }
    // A transfer from the author takes 8-12 s. The slow three's places go to three of the fast four once their pace is
    // known (`servePaceMs` from the offer; at 12x their first word comes at 12 s), and the fourth gets one when a fast
    // transfer ends: 18 s / 25 s (4x), 25 s / 36 s (12x). Before, the fast four waited for the slow three to be done:
    // 61 s (4x), 178 s (12x).
    expect(Math.max(...fast.map(p => doneAt.get(p) ?? Infinity))).toBeLessThan(within);
    // The slow ones still get the file, from a member done or the author again, and each place went once.
    for (const p of others) expect(sha(t.got(p, id, messageId).bytes!)).toBe(meta.d);
    for (const p of slow) expect(t.seen.filter(s => s.from === "alice" && s.to === p.name && s.frame.t === "pf-offer")).toHaveLength(1);
  });

  it("a member served slowly does not leave its holder for one that only just came to hold the file: its places may all be taken", { timeout: 600_000 }, async () => {
    const t = new FilesWorld();
    const { peers: [alice, bob, a1, a2, a3, a4, a5], id } = await t.mesh(["alice", "bob", "a1", "a2", "a3", "a4", "a5"]);
    const askers = [bob, a1, a2, a3, a4, a5];
    for (const p of askers) t.files.get(p)!.settings.autoDownloads = false;
    // Every member's upload is slow alike: what its askers confirm to it goes once every 6 s.
    t.hold = (_, __, frame) => frame.t === "pf-accept" || frame.t === "pf-got";
    const settled = async () => { for (let i = 0; i < 40; i++) await t.world.settle(); };
    const { messageId, meta } = await t.send(alice, id, pattern(8 * 1024 * 1024, 11));
    await t.world.until(() => askers.every(p => !!t.got(p, id, messageId).message?.file), 60_000);
    const start = t.world.now, mark = t.seen.length;
    const ask = (p: Peer) => p.groups.downloadFile(t.got(p, id, messageId).message!.file!.id);
    let step = 0;
    const run = async (until: () => boolean, max: number) => {
      for (let i = 0; i < max && !until(); i++) {
        await t.world.run(1_000);
        await settled();
        if (++step % 6 === 0) {
          t.release(id);
          t.hold = (_, __, frame) => frame.t === "pf-accept" || frame.t === "pf-got";
          await settled();
        }
      }
    };
    // Bob first; a1/a2 later take alice's other two places, a3-a5 are turned away busy. Bob is done while a1/a2 are about
    // half way: the waiters ask him at once and take his three places.
    await ask(bob);
    await run(() => false, 30);
    await ask(a1); await ask(a2);
    await run(() => false, 2);
    for (const p of [a3, a4, a5]) await ask(p);
    await run(() => askers.every(p => t.done(p, id, messageId)), 600);
    expect(askers.every(p => t.done(p, id, messageId))).toBe(true);
    const frames = t.seen.slice(mark);
    // a1/a2 stay with alice, moving all along: none of them asks bob and is turned away busy. Alice may give one's place
    // to a waiter once for its pace (`servePaceMs`), and serves it again; never more.
    for (const p of [a1, a2]) {
      expect(frames.filter(s => s.to === p.name && s.frame.t === "group-want-no" && s.frame.why === "busy").map(s => s.from), p.name).toEqual([]);
      const offers = frames.filter(s => s.to === p.name && s.frame.t === "pf-offer").map(s => s.from);
      expect(offers.every(from => from === "alice") && offers.length <= 2, `${p.name}: ${offers}`).toBe(true);
    }
    for (const p of askers) expect(sha(t.got(p, id, messageId).bytes!)).toBe(meta.d);
    expect((t.world.now - start) / 1000).toBeLessThan(600);
  });

  it("files a holder named wait on it only behind the author's edge: one it is slow to serve does not hold back the rest, which another member in reach serves", async () => {
    const t = new FilesWorld();
    const { peers: [alice, bob, carol, dave], id } = await t.mesh(["alice", "bob", "carol", "dave"]);
    t.files.get(bob)!.settings.autoDownloads = false;
    // Carol's word that she holds them never reaches Bob (lost, or older than what she names); Dave's does.
    t.hold = (from, to, frame) => from === carol && to === bob && frame.t === "group-have";
    const sent = [];
    for (let i = 0; i < 6; i++) sent.push(await t.send(alice, id, pattern(64 * 1024, 50 + i), { name: `alice-${i}.bin` }));
    const named = (p: Peer) => sent.every(s => t.seen.some(x => x.from === p.name && x.to === "bob" && x.frame.t === "group-have" && (x.frame.ids as string[]).includes(s.messageId)));
    await t.world.until(() => sent.every(s => t.done(carol, id, s.messageId) && t.done(dave, id, s.messageId)) && named(dave), 5 * 60_000);
    alice.online = false;
    await t.world.run(2_000);
    // Dave offers what Bob asks him for, and its bytes never come.
    t.hold = (from, to, frame) => (from === carol && to === bob && frame.t === "group-have") || (from === dave && to === bob && frame.t === "pf-data");
    for (const s of sent) await bob.groups.downloadFile(t.got(bob, id, s.messageId).message!.file!.id);
    // Before, every file Dave named waited its turn behind the one he was asked for, and Carol was never asked.
    await t.world.run(GROUP_FILE_LIMITS.wantWaitMs - 5_000);
    expect(sent.filter(s => t.done(bob, id, s.messageId)).length).toBeGreaterThanOrEqual(5);
    expect(t.seen.some(s => s.from === "bob" && s.to === "carol" && s.frame.t === "group-want")).toBe(true);
    await t.world.until(() => sent.every(s => t.done(bob, id, s.messageId)), 5 * 60_000);
    for (const s of sent) expect(sha(t.got(bob, id, s.messageId).bytes!)).toBe(s.meta.d);
  });

  it.each([1, 6])("%i files a member named and then answers busy for, the author gone, come from another member in reach that holds them", async count => {
    const t = new FilesWorld();
    const { peers: [alice, bob, carol, mallory], id } = await t.mesh(["alice", "bob", "carol", "mallory"]);
    t.files.get(bob)!.settings.autoDownloads = false;
    // Carol's word that she holds them never reaches Bob (lost, or older than what she names).
    t.hold = (from, to, frame) => from === carol && to === bob && frame.t === "group-have";
    const sent = [];
    for (let i = 0; i < count; i++) sent.push(await t.send(alice, id, pattern(16 * 1024, 80 + i), { name: `alice-${i}.bin` }));
    await t.world.until(() => sent.every(s => t.done(carol, id, s.messageId) && t.done(mallory, id, s.messageId) && !!t.got(bob, id, s.messageId).message?.file), 5 * 60_000);
    alice.online = false;
    await t.world.run(2_000);
    // Mallory says she holds them all, and answers every want busy (serving turned off).
    t.files.get(mallory)!.settings.serveFiles = false;
    t.say(mallory, bob, id, { t: "group-have", g: id, ids: sent.map(s => s.messageId) });
    await t.world.run(1_000);
    for (const s of sent) await bob.groups.downloadFile(t.got(bob, id, s.messageId).message!.file!.id);
    // Before, a known holder's busy kept every other member from being asked: the files came one per round, or never.
    await t.world.run(GROUP_FILE_LIMITS.wantWaitMs - 5_000);
    expect(sent.filter(s => t.done(bob, id, s.messageId)).length).toBe(count);
    for (const s of sent) expect(sha(t.got(bob, id, s.messageId).bytes!)).toBe(s.meta.d);
    expect(t.seen.filter(s => s.to === "bob" && s.frame.t === "pf-offer").every(s => s.from === "carol")).toBe(true);
  });

  it.each([2, 6])("%i files sent together reach a group of 16 as fast as its edges carry them, with no wait for the next group-have", async count => {
    const t = new FilesWorld();
    const { peers: [alice, ...others], id } = await t.mesh(Array.from({ length: 16 }, (_, i) => `m${i}`));
    const sent = await Promise.all(Array.from({ length: count }, (_, i) => t.send(alice, id, pattern(50_000, i + 1), { name: `photo-${i}.jpg` })));
    const start = t.world.now, at: number[] = [];
    // An edge here carries a whole file within a second: what takes longer is a member waiting to hear whom to ask.
    while (!others.every(p => sent.every(s => t.done(p, id, s.messageId))) && t.world.now - start < 120_000) {
      await t.world.run(1000);
      at.push(others.reduce((n, p) => n + sent.filter(s => t.done(p, id, s.messageId)).length, 0));
    }
    expect(at.at(-1)).toBe(15 * count);
    // A second with nothing arriving is a member that was turned away as busy, or waits for a holder, and was not told.
    expect(at.filter((n, i) => n === (at[i - 1] ?? 0))).toEqual([]);
    // A file waiting behind another on the author's edge waits for it, or for a holder's word: before, each member asked
    // every other member for the second and later files, and they all answered gone (1,050 for six files).
    const gone = t.seen.filter(s => s.frame.t === "group-want-no" && s.frame.why === "gone");
    expect(gone.length).toBeLessThanOrEqual(others.length);
    for (const p of others) for (const s of sent) expect(sha(t.got(p, id, s.messageId).bytes!)).toBe(s.meta.d);
  });

  it("an edge takes a few group-have frames in a window, and what is past them is said when it has room again", async () => {
    // Set before the edges are: an edge counts its frames from when it is made.
    Object.assign(limits, { haveFrames: 2, haveIds: 1 });
    const t = new FilesWorld();
    const { peers: [alice, bob], id } = await t.mesh(["alice", "bob"]);
    // Bob fetches nothing by itself: what goes on the edge is what Alice says she holds.
    t.files.get(bob)!.settings.autoDownloads = false;
    const sent = await Promise.all([1, 2, 3, 4, 5].map(seed => t.send(alice, id, pattern(1000, seed))));
    const said = () => t.seen.filter(s => s.from === "alice" && s.frame.t === "group-have").flatMap(s => s.frame.ids as string[]);
    const start = t.world.now;
    await t.world.run(GROUP_FILE_LIMITS.haveWindowMs - 1000);
    expect(said()).toHaveLength(2);
    await t.world.until(() => said().length === 5, 60_000);
    // Each file said once, the last of them two windows on.
    expect(said().sort()).toEqual(sent.map(s => s.messageId).sort());
    expect(t.world.now - start).toBeGreaterThan(2 * GROUP_FILE_LIMITS.haveWindowMs);
  });

  const serving = (p: Peer) => (p.groups.files as unknown as { servingNow(): { peer: string; size: number }[] }).servingNow();

  it("what a holder sends counts toward its day whatever the asker confirms, and an asker cannot have it sent past the day", async () => {
    const t = new FilesWorld();
    const { peers: [alice, bob, carol], id } = await t.mesh(["alice", "bob", "carol"]);
    for (const p of [bob, carol]) t.files.get(p)!.settings.autoDownloads = false;
    const size = 200_000;
    limits.serveBytesPerDay = 1_000_000;
    const { messageId } = await t.send(alice, id, pattern(size, 3));
    await t.world.run(2_000);
    // Bob's side of files/3 is not the app here: it confirms every byte, and answers each `pf-sum` with `pf-accept
    // {offset: 0}` (the file again from the start) `again` times, then leaves with nothing confirmed.
    const edge = bob.host.edges(id).get(t.key(alice, id))!;
    let again = 0, sent = 0, sums = 0, aborts = 0;
    t.world.drop = (from, to, frame) => {
      if (frame.t !== "pf-data") t.seen.push({ from: from.name, to: to.name, frame });
      if (from !== alice || to !== bob || typeof frame.t !== "string" || !frame.t.startsWith("pf-")) return false;
      // Answered once Alice's app is done sending the frame, as over a network.
      const answer = (reply: Record<string, unknown>) => queueMicrotask(() => t.world.sendFiles(bob, edge, { ...reply, id: frame.id }));
      if (frame.t === "pf-offer") answer({ t: "pf-accept", offset: 0 });
      else if (frame.t === "pf-data") { const bytes = Buffer.from(frame.data as string, "base64url").length; sent += bytes; answer({ t: "pf-got", offset: (frame.offset as number) + bytes }); }
      else if (frame.t === "pf-sum") { sums++; answer({ t: "pf-accept", offset: 0 }); if (sums > again) answer({ t: "pf-refuse", why: "invalid" }); }
      else if (frame.t === "pf-abort") aborts++;
      return true;
    };
    const answers = (to: string) => t.seen.filter(s => s.from === "alice" && s.to === to && (s.frame.t === "group-want-no" || s.frame.t === "pf-offer")).map(s => s.frame.t === "pf-offer" ? "offer" : s.frame.why);
    // The file three times in one transfer, ended with nothing confirmed: 600 kB of the day's 1 MB went.
    again = 2;
    t.say(bob, alice, id, { t: "group-want", g: id, id: messageId });
    await t.world.until(() => sums === 3 && !serving(alice).length, 60_000);
    expect(sent).toBeGreaterThanOrEqual(3 * size);
    const first = sent;
    // Asked again, with no end to it: Alice stops at the day's bytes and says so.
    again = 40;
    t.say(bob, alice, id, { t: "group-want", g: id, id: messageId });
    await t.world.until(() => aborts > 0 || sums > 40, 10 * 60_000);
    expect(aborts).toBe(1);
    expect(sent).toBeGreaterThan(first);
    expect(sent).toBeLessThanOrEqual(limits.serveBytesPerDay + 2 * 16 * 1024);
    expect(serving(alice)).toEqual([]);
    // The day is spent: nobody else is served either.
    for (const p of [bob, carol]) t.say(p, alice, id, { t: "group-want", g: id, id: messageId });
    await t.world.run(1_000);
    expect(answers("bob")).toEqual(["offer", "offer", "day"]);
    expect(answers("carol")).toEqual(["day"]);
  });

  const servedToday = (p: Peer) => (p.groups.files as unknown as { served: { bytes: number } }).served.bytes;

  it("an asker that says it has the whole file costs the holder none of its day, and the next member is served", async () => {
    const t = new FilesWorld();
    const { peers: [alice, bob, carol], id } = await t.mesh(["alice", "bob", "carol"]);
    for (const p of [bob, carol]) t.files.get(p)!.settings.autoDownloads = false;
    const size = 100_000;
    limits.serveBytesPerDay = 10 * size;
    const { messageId, meta } = await t.send(alice, id, pattern(size, 5));
    await t.world.run(2_000);
    // Bob's side of files/3 is not the app here: it accepts each offer from the file's end, so no data comes, and
    // refuses the file at its `pf-sum`.
    const edge = bob.host.edges(id).get(t.key(alice, id))!;
    let data = 0, sums = 0;
    t.world.drop = (from, to, frame) => {
      t.seen.push({ from: from.name, to: to.name, frame });
      if (from !== alice || to !== bob || typeof frame.t !== "string" || !frame.t.startsWith("pf-")) return false;
      const answer = (reply: Record<string, unknown>) => queueMicrotask(() => t.world.sendFiles(bob, edge, { ...reply, id: frame.id }));
      if (frame.t === "pf-offer") answer({ t: "pf-accept", offset: size });
      else if (frame.t === "pf-data") data++;
      else if (frame.t === "pf-sum") { sums++; answer({ t: "pf-refuse", why: "no-room" }); }
      return true;
    };
    // One more time than the day holds the file.
    for (let i = 1; i <= 11; i++) {
      t.say(bob, alice, id, { t: "group-want", g: id, id: messageId });
      await t.world.until(() => sums === i && !serving(alice).length, 60_000);
    }
    expect(data).toBe(0);
    expect(servedToday(alice)).toBe(0);
    // Carol, on the app, gets the file from Alice (Bob holds none of it).
    await carol.groups.downloadFile(t.got(carol, id, messageId).message!.file!.id);
    await t.world.until(() => t.done(carol, id, messageId), 5 * 60_000);
    expect(sha(t.got(carol, id, messageId).bytes!)).toBe(meta.d);
    expect(servedToday(alice)).toBe(size);
  });

  it("a member holds one serving place, and a transfer that only goes back and forth is let go", async () => {
    const t = new FilesWorld();
    const { peers: [alice, bob, carol], id } = await t.mesh(["alice", "bob", "carol"]);
    for (const p of [bob, carol]) t.files.get(p)!.settings.autoDownloads = false;
    const tiny = await t.send(alice, id, pattern(1_000, 7)), report = await t.send(alice, id, pattern(100_000, 8));
    await t.world.run(2_000);
    // Bob's side of files/3 is not the app here: it accepts each offer from the file's end, never says `pf-done`, and
    // every 10 seconds accepts again one byte back or forth.
    const edge = bob.host.edges(id).get(t.key(alice, id))!;
    const wires: string[] = [];
    t.world.drop = (from, to, frame) => {
      t.seen.push({ from: from.name, to: to.name, frame });
      if (from !== alice || to !== bob || typeof frame.t !== "string" || !frame.t.startsWith("pf-")) return false;
      if (frame.t === "pf-offer") {
        wires.push(frame.id as string);
        queueMicrotask(() => t.world.sendFiles(bob, edge, { t: "pf-accept", id: frame.id, offset: 1_000 }));
      }
      return true;
    };
    const answers = (to: string) => t.seen.filter(s => s.from === "alice" && s.to === to && (s.frame.t === "group-want-no" || s.frame.t === "pf-offer")).map(s => s.frame.t === "pf-offer" ? "offer" : s.frame.why);
    for (let i = 0; i < 3; i++) {
      t.say(bob, alice, id, { t: "group-want", g: id, id: tiny.messageId });
      await t.world.run(300);
    }
    // One done but for its `pf-done` (which the next want may overtake), and one more: never all three places.
    expect(answers("bob")).toEqual(["offer", "offer", "busy"]);
    await carol.groups.downloadFile(t.got(carol, id, report.messageId).message!.file!.id);
    for (let i = 0; i < 6; i++) {
      await t.world.run(10_000);
      for (const wire of wires) t.world.sendFiles(bob, edge, { t: "pf-accept", id: wire, offset: i % 2 ? 1_000 : 999 });
    }
    expect(t.done(carol, id, report.messageId)).toBe(true);
    // A minute of going back and forth is no progress: Bob's transfers were let go, and he is served again.
    t.say(bob, alice, id, { t: "group-want", g: id, id: tiny.messageId });
    await t.world.run(300);
    expect(answers("bob").slice(3)).toEqual(["offer"]);
    expect(serving(alice).filter(a => a.peer === t.key(bob, id))).toHaveLength(1);
  });

  it("members that each confirm a little now and then do not keep a holder's places: they are let go, or give a place to the next member", async () => {
    const t = new FilesWorld();
    const { peers: [alice, bob, carol, dave, erin], id } = await t.mesh(["alice", "bob", "carol", "dave", "erin"]);
    for (const p of [bob, carol, dave, erin]) { t.files.get(p)!.settings.autoDownloads = false; t.files.get(p)!.settings.serveFiles = false; }
    const { messageId, meta } = await t.send(alice, id, pattern(3 * 1024 * 1024, 9), { name: "big.bin" });
    await t.world.run(2_000);
    // Bob's, Carol's and Dave's side of files/3 is not the app: each accepts the offer from 0, then confirms `step` more
    // bytes every 25 seconds, and asks again as soon as its transfer is let go.
    const askers = [bob, carol, dave], confirmed = new Map<string, { peer: Peer; offset: number }>();
    let step = 1;
    t.world.drop = (from, to, frame) => {
      t.seen.push({ from: from.name, to: to.name, frame });
      if (from !== alice || !askers.includes(to) || typeof frame.t !== "string") return false;
      if (frame.t === "pf-offer") {
        confirmed.set(frame.id as string, { peer: to, offset: 0 });
        queueMicrotask(() => t.world.sendFiles(to, to.host.edges(id).get(t.key(alice, id))!, { t: "pf-accept", id: frame.id, offset: 0 }));
      }
      if (frame.t === "pf-abort" || frame.t === "pf-refuse") {
        confirmed.delete(frame.id as string);
        queueMicrotask(() => t.say(to, alice, id, { t: "group-want", g: id, id: messageId }));
      }
      return frame.t.startsWith("pf-");
    };
    const trickle = async (ms: number) => {
      for (let at = 0; at < ms; at += 25_000) {
        await t.world.run(25_000, 1_000);
        for (const [wire, c] of confirmed) { c.offset += step; t.world.sendFiles(c.peer, c.peer.host.edges(id).get(t.key(alice, id))!, { t: "pf-got", id: wire, offset: c.offset }); }
      }
    };
    for (const p of askers) t.say(p, alice, id, { t: "group-want", g: id, id: messageId });
    await t.world.run(1_000);
    expect(serving(alice)).toHaveLength(3);
    // A byte every 25 seconds is not moving: their transfers are let go after 30 seconds, and asked again.
    const first = [...confirmed.keys()];
    await trickle(75_000);
    expect([...confirmed.keys()].some(wire => first.includes(wire))).toBe(false);
    // 16 KiB every 25 seconds is, but a place is kept that long only while nobody else waits: Erin is served.
    step = GROUP_FILE_LIMITS.serveMoveBytes;
    await trickle(GROUP_FILE_LIMITS.servePlaceMs);
    await erin.groups.downloadFile(t.got(erin, id, messageId).message!.file!.id);
    const asked = t.world.now;
    while (!t.done(erin, id, messageId) && t.world.now - asked < 20 * 60_000) await trickle(25_000);
    expect(t.world.now - asked).toBeLessThan(GROUP_FILE_LIMITS.servePlaceMs + 2 * GROUP_FILE_LIMITS.wantWaitMs);
    expect(sha(t.got(erin, id, messageId).bytes!)).toBe(meta.d);
  });

  it("a place held long is not given to a member the day's serving would turn away anyway: its transfer goes on", async () => {
    const t = new FilesWorld();
    const { peers: [alice, bob, carol, dave, erin], id } = await t.mesh(["alice", "bob", "carol", "dave", "erin"]);
    for (const p of [bob, carol, dave, erin]) { t.files.get(p)!.settings.autoDownloads = false; t.files.get(p)!.settings.serveFiles = false; }
    const size = 3 * 1024 * 1024;
    const { messageId } = await t.send(alice, id, pattern(size, 10), { name: "big.bin" });
    await t.world.run(2_000);
    // Room in the day for the three served now, and not one byte more: a fourth would pass it, whoever ends.
    limits.serveBytesPerDay = 3 * size + 1;
    // Bob's, Carol's and Dave's side of files/3 is not the app: each accepts the offer and confirms `serveMoveBytes`
    // more every 25 seconds, so their transfers are moving.
    const askers = [bob, carol, dave], confirmed = new Map<string, { peer: Peer; offset: number }>();
    t.world.drop = (from, to, frame) => {
      t.seen.push({ from: from.name, to: to.name, frame });
      if (from !== alice || !askers.includes(to) || typeof frame.t !== "string") return false;
      if (frame.t === "pf-offer") {
        confirmed.set(frame.id as string, { peer: to, offset: 0 });
        queueMicrotask(() => t.world.sendFiles(to, to.host.edges(id).get(t.key(alice, id))!, { t: "pf-accept", id: frame.id, offset: 0 }));
      }
      return frame.t.startsWith("pf-");
    };
    for (const p of askers) t.say(p, alice, id, { t: "group-want", g: id, id: messageId });
    await t.world.run(1_000);
    expect(serving(alice)).toHaveLength(3);
    for (let at = 0; at < GROUP_FILE_LIMITS.servePlaceMs + 25_000; at += 25_000) {
      await t.world.run(25_000, 1_000);
      for (const [wire, c] of confirmed) { c.offset += GROUP_FILE_LIMITS.serveMoveBytes; t.world.sendFiles(c.peer, c.peer.host.edges(id).get(t.key(alice, id))!, { t: "pf-got", id: wire, offset: c.offset }); }
    }
    const mark = t.seen.length;
    t.say(erin, alice, id, { t: "group-want", g: id, id: messageId });
    await t.world.run(1_000);
    const after = t.seen.slice(mark).filter(s => s.from === "alice");
    expect(after.filter(s => s.to === "erin" && s.frame.t === "group-want-no").map(s => s.frame.why)).toEqual(["day"]);
    // Nobody's transfer ended for her.
    expect(after.filter(s => s.frame.t === "pf-abort" || s.frame.t === "pf-cancel")).toEqual([]);
    expect(serving(alice)).toHaveLength(3);
  });

  /**
   * A full holder serving Bob, Carol and Dave a file of `size`, whose sides of files/3 accept each offer and confirm
   * `serveMoveBytes` more every `every` ms (by default 25 seconds: moving, and slow), for `ms`. Then Erin asks.
   */
  const fullHolder = async (t: FilesWorld, ms: number, every = 25_000, size = 3 * 1024 * 1024) => {
    const { peers: [alice, bob, carol, dave, erin], id } = await t.mesh(["alice", "bob", "carol", "dave", "erin"]);
    for (const p of [bob, carol, dave, erin]) { t.files.get(p)!.settings.autoDownloads = false; t.files.get(p)!.settings.serveFiles = false; }
    const { messageId } = await t.send(alice, id, pattern(size, 13), { name: "big.bin" });
    await t.world.run(2_000);
    const askers = [bob, carol, dave], confirmed = new Map<string, { peer: Peer; offset: number }>();
    t.world.drop = (from, to, frame) => {
      t.seen.push({ from: from.name, to: to.name, frame });
      if (from !== alice || !askers.includes(to) || typeof frame.t !== "string") return false;
      if (frame.t === "pf-offer") {
        confirmed.set(frame.id as string, { peer: to, offset: 0 });
        queueMicrotask(() => t.world.sendFiles(to, to.host.edges(id).get(t.key(alice, id))!, { t: "pf-accept", id: frame.id, offset: 0 }));
      }
      if (frame.t === "pf-abort" || frame.t === "pf-refuse") confirmed.delete(frame.id as string);
      return frame.t.startsWith("pf-");
    };
    const trickle = async (ms: number) => {
      for (let at = 0; at < ms; at += every) {
        await t.world.run(every, 1_000);
        for (const [wire, c] of confirmed) { c.offset += GROUP_FILE_LIMITS.serveMoveBytes; t.world.sendFiles(c.peer, c.peer.host.edges(id).get(t.key(alice, id))!, { t: "pf-got", id: wire, offset: c.offset }); }
      }
    };
    for (const p of askers) t.say(p, alice, id, { t: "group-want", g: id, id: messageId });
    await t.world.run(1_000);
    expect(serving(alice)).toHaveLength(3);
    await trickle(ms);
    return { alice, erin, id, messageId, trickle };
  };

  it("a holder whose device's clock is set ahead cuts none of the transfers it serves at a good pace: the next member hears busy", async () => {
    const t = new FilesWorld();
    // Each asker's file comes in 96 seconds: 50 of them before Alice's clock jumps an hour ahead, 25 after.
    const { alice, erin, id, messageId, trickle } = await fullHolder(t, 50_000, 1_000, 1536 * 1024);
    alice.clock = 60 * 60_000;
    await trickle(25_000);
    const mark = t.seen.length;
    t.say(erin, alice, id, { t: "group-want", g: id, id: messageId });
    await t.world.run(1_000);
    const after = t.seen.slice(mark).filter(s => s.from === "alice");
    expect(after.filter(s => s.to === "erin" && (s.frame.t === "group-want-no" || s.frame.t === "pf-offer")).map(s => s.frame.why ?? s.frame.t)).toEqual(["busy"]);
    expect(t.seen.filter(s => s.from === "alice" && (s.frame.t === "pf-abort" || s.frame.t === "pf-cancel"))).toEqual([]);
    expect(serving(alice)).toHaveLength(3);
  });

  it("a full holder whose device's clock is set back still gives the place held longest to the next member", async () => {
    const t = new FilesWorld();
    const { alice, erin, id, messageId, trickle } = await fullHolder(t, 25_000);
    // Alice's clock goes an hour back, and her places, still moving, are held past `servePlaceMs`.
    alice.clock = -60 * 60_000;
    await trickle(GROUP_FILE_LIMITS.servePlaceMs);
    const mark = t.seen.length;
    t.say(erin, alice, id, { t: "group-want", g: id, id: messageId });
    await t.world.run(1_000);
    const after = t.seen.slice(mark).filter(s => s.from === "alice" && s.to === "erin");
    expect(after.filter(s => s.frame.t === "group-want-no" || s.frame.t === "pf-offer").map(s => s.frame.why ?? s.frame.t)).toEqual(["pf-offer"]);
  });

  it.each([["no step", 0], ["set back an hour", -60 * 60_000]])("a full holder cuts no place for a member it turned away busy longer than `wantWaitMs` ago, its device's clock %s", async (_, step) => {
    const t = new FilesWorld();
    // Each asker's file comes in 400 seconds, at a good pace: Erin, asking after 260 of them, hears busy.
    const { alice, erin, id, messageId, trickle } = await fullHolder(t, 260_000, 2_000, 3200 * 1024);
    t.say(erin, alice, id, { t: "group-want", g: id, id: messageId });
    await t.world.run(1_000);
    expect(t.seen.filter(s => s.from === "alice" && s.to === "erin" && s.frame.t === "group-want-no").map(s => s.frame.why)).toEqual(["busy"]);
    alice.clock = step;
    // A minute on, the places are held past `servePlaceMs`, and Erin has long moved on: none of them is given up for her.
    const mark = t.seen.length;
    await trickle(60_000);
    expect(t.seen.slice(mark).filter(s => s.from === "alice" && (s.frame.t === "pf-abort" || s.frame.t === "pf-cancel"))).toEqual([]);
    expect(serving(alice)).toHaveLength(3);
  });

  /**
   * Bob asks for a file Alice and Carol both hold; what he confirms to the first of them that offers it goes once every
   * `every` seconds of `step`. `offers`: who offered it to him since he asked.
   */
  const twoHolders = async (t: FilesWorld, size: number, every: number) => {
    const { peers: [alice, bob, carol], id } = await t.mesh(["alice", "bob", "carol"]);
    for (const p of [bob, carol]) t.files.get(p)!.settings.autoDownloads = false;
    const { messageId, meta } = await t.send(alice, id, pattern(size, 14));
    await t.world.until(() => [bob, carol].every(p => !!t.got(p, id, messageId).message?.file), 60_000);
    await carol.groups.downloadFile(t.got(carol, id, messageId).message!.file!.id);
    await t.world.until(() => t.done(carol, id, messageId), 5 * 60_000);
    await t.world.run(15_000);
    t.say(carol, bob, id, { t: "group-have", g: id, ids: [messageId] });
    await t.world.run(1_000);
    let first: string | undefined;
    const paced = (from: Peer, to: Peer, frame: Record<string, unknown>) => {
      if (!first && to === bob && frame.t === "pf-offer") first = from.name;
      return from === bob && to.name === first && (frame.t === "pf-accept" || frame.t === "pf-got");
    };
    t.hold = paced;
    const mark = t.seen.length;
    await bob.groups.downloadFile(t.got(bob, id, messageId).message!.file!.id);
    let steps = 0;
    const step = async () => { await t.world.run(1_000); if (++steps % every === 0) { t.release(id); t.hold = paced; } };
    const offers = () => t.seen.slice(mark).filter(s => s.to === "bob" && s.frame.t === "pf-offer").map(s => s.from);
    return { bob, id, messageId, meta, step, offers };
  };

  it("a member downloading at a good pace stays with its holder when its device's clock is set ahead mid-way", async () => {
    const t = new FilesWorld();
    // Done in about 10 seconds at its pace, well within `wantWaitMs`: at `slowAfterMs` what is left of it comes within
    // 30 s at the pace so far, its window still opening. (768 KiB was not: only the real clock's round trips, much
    // shorter than the world's steps, opened the window at once, and a test process paused under load left it slow.)
    const { bob, id, messageId, meta, step, offers } = await twoHolders(t, 384 * 1024, 1);
    for (let i = 0; i < 3; i++) await step();
    expect(offers()).toHaveLength(1);
    expect(t.done(bob, id, messageId)).toBe(false);
    bob.clock = 60 * 60_000;
    for (let i = 0; i < 120 && !t.done(bob, id, messageId); i++) await step();
    expect(sha(t.got(bob, id, messageId).bytes!)).toBe(meta.d);
    // The holder that offered first served it all: Bob neither left it as slow nor as stalled.
    expect(offers()).toHaveLength(1);
  });

  it("a member served slowly leaves its holder for another though its device's clock was set back after the offer", async () => {
    const t = new FilesWorld();
    const { bob, id, messageId, step, offers } = await twoHolders(t, 8 * 1024 * 1024, 6);
    for (let i = 0; i < 10 && !offers().length; i++) await step();
    expect(offers()).toHaveLength(1);
    bob.clock = -60 * 60_000;
    const set = t.world.now;
    for (let i = 0; i < 60 && offers().length < 2; i++) await step();
    // Within `slowAfterMs` and a few seconds, not an hour: the other holder offers it, from what came.
    expect(new Set(offers()).size).toBe(2);
    expect(t.world.now - set).toBeLessThan(GROUP_FILE_LIMITS.slowAfterMs + 5_000);
    expect(t.done(bob, id, messageId)).toBe(false);
  });

  /**
   * Alice wrote a file that Carol holds too; Bob asks for it. The first holder to answer is held up on its way to Bob
   * (none of its files/3 frames reach him) until `release`, so Bob's want waits for that holder's offer.
   */
  const silentFirst = async (t: FilesWorld) => {
    const { peers: [alice, bob, carol], id } = await t.mesh(["alice", "bob", "carol"]);
    for (const p of [bob, carol]) t.files.get(p)!.settings.autoDownloads = false;
    const { messageId } = await t.send(alice, id, pattern(256 * 1024, 15));
    await t.world.until(() => [bob, carol].every(p => !!t.got(p, id, messageId).message?.file), 60_000);
    await carol.groups.downloadFile(t.got(carol, id, messageId).message!.file!.id);
    await t.world.until(() => t.done(carol, id, messageId), 5 * 60_000);
    await t.world.run(15_000);
    t.say(carol, bob, id, { t: "group-have", g: id, ids: [messageId] });
    await t.world.run(1_000);
    let first: string | undefined;
    t.hold = (from, to, frame) => {
      if (!first && to === bob && frame.t === "pf-offer") first = from.name;
      return to === bob && from.name === first && typeof frame.t === "string" && frame.t.startsWith("pf-");
    };
    const mark = t.seen.length;
    const offers = () => new Set(t.seen.slice(mark).filter(s => s.to === "bob" && s.frame.t === "pf-offer").map(s => s.from));
    await bob.groups.downloadFile(t.got(bob, id, messageId).message!.file!.id);
    return { bob, id, messageId, offers };
  };

  it.each([["an hour", 60 * 60_000], ["ten minutes", 10 * 60_000]])("a member whose holder never offers asks the next one after `wantWaitMs` though its device's clock was set back %s", async (_, back) => {
    const t = new FilesWorld();
    const { bob, id, messageId, offers } = await silentFirst(t);
    for (let i = 0; i < 10 && !offers().size; i++) await t.world.run(1_000);
    expect(offers().size).toBe(1);
    bob.clock = -back;
    const set = t.world.now;
    for (let i = 0; i < 120 && offers().size < 2; i++) await t.world.run(5_000);
    // Within `wantWaitMs` and a step, not the length of the jump: the other holder offers it.
    expect(offers().size).toBe(2);
    expect(t.world.now - set).toBeLessThan(GROUP_FILE_LIMITS.wantWaitMs + 5_000);
    await t.world.until(() => t.done(bob, id, messageId), 5 * 60_000);
  });

  it("a member whose device's clock is set ahead just after it asks waits for the offer of the holder it asked", async () => {
    const t = new FilesWorld();
    const { bob, id, messageId, offers } = await silentFirst(t);
    bob.clock = 60 * 60_000;
    for (let i = 0; i < 10 && !offers().size; i++) await t.world.run(1_000);
    expect(offers().size).toBe(1);
    // The holder's offer is on its way a few seconds more, well within `wantWaitMs`: Bob does not ask the next one.
    await t.world.run(5_000);
    expect(offers().size).toBe(1);
    t.release(id);
    await t.world.until(() => t.done(bob, id, messageId), 5 * 60_000);
    expect(offers().size).toBe(1);
  });

  it("a holder that serves the rest of a file counts that rest toward its day, not the whole file", async () => {
    const t = new FilesWorld();
    const { peers: [alice, bob, carol], id } = await t.mesh(["alice", "bob", "carol"]);
    carol.online = false;
    await t.world.run(2_000);
    const size = 600_000, cut = 512 * 1024;
    const { messageId, meta } = await t.send(alice, id, pattern(size, 12));
    await t.world.until(() => t.done(bob, id, messageId), 60_000);
    // Alice's bytes to Carol stop coming past the first 512 KiB; Carol goes on with Bob from what she has.
    t.hold = (from, to, frame) => from === alice && to === carol && frame.t === "pf-data" && (frame.offset as number) >= cut;
    t.world.reopen(carol);
    await t.world.until(() => t.done(carol, id, messageId) && !serving(bob).length, 10 * 60_000);
    expect(sha(t.got(carol, id, messageId).bytes!)).toBe(meta.d);
    expect(t.seen.filter(s => s.from === "carol" && s.to === "bob" && s.frame.t === "pf-accept").map(s => s.frame.offset)).toEqual([cut]);
    expect(servedToday(bob)).toBe(size - cut);
  });

  it("askers that go away mid-download free the holder's places, and the next member is served", async () => {
    const t = new FilesWorld();
    const { peers: [alice, bob, carol, dave, erin], id } = await t.mesh(["alice", "bob", "carol", "dave", "erin"]);
    for (const p of [bob, carol, dave, erin]) t.files.get(p)!.settings.autoDownloads = false;
    const { messageId, meta } = await t.send(alice, id, pattern(3 * 1024 * 1024, 7), { name: "big.bin" });
    await t.world.run(2_000);
    const fileOf = (p: Peer) => t.got(p, id, messageId).message!.file!.id;
    for (const p of [bob, carol, dave]) await p.groups.downloadFile(fileOf(p));
    await t.world.until(() => [bob, carol, dave].every(p => (t.files.get(p)!.transfers.get(fileOf(p))?.transferred ?? 0) > 0), 5 * 60_000);
    // All three go (phone asleep, app closed) and do not come back.
    for (const p of [bob, carol, dave]) p.online = false;
    await t.world.run(2 * GROUP_FILE_LIMITS.wantWaitMs, 1_000);
    expect(serving(alice)).toEqual([]);
    await erin.groups.downloadFile(fileOf(erin));
    await t.world.until(() => t.done(erin, id, messageId), 10 * 60_000, 1_000);
    expect(sha(t.got(erin, id, messageId).bytes!)).toBe(meta.d);
  });

  it("a member removed mid-download frees the holder's place", async () => {
    const t = new FilesWorld();
    const { peers: [alice, bob, carol], id } = await t.mesh(["alice", "bob", "carol"]);
    for (const p of [bob, carol]) t.files.get(p)!.settings.autoDownloads = false;
    const { messageId } = await t.send(alice, id, pattern(3 * 1024 * 1024, 8), { name: "big.bin" });
    await t.world.run(2_000);
    const fileId = t.got(carol, id, messageId).message!.file!.id;
    await carol.groups.downloadFile(fileId);
    await t.world.until(() => (t.files.get(carol)!.transfers.get(fileId)?.transferred ?? 0) > 0, 5 * 60_000);
    expect(serving(alice)).toHaveLength(1);
    await alice.groups.remove(id, t.key(carol, id));
    await t.world.run(5_000, 1_000);
    expect(serving(alice)).toEqual([]);
  });

  it("files announced together come one after another from their author, not a busy answer and a wait each", async () => {
    const t = new FilesWorld();
    const { peers: [alice, bob], id } = await t.mesh(["alice", "bob"]);
    const sent = await Promise.all([1, 2, 3, 4, 5].map(seed => t.send(alice, id, pattern(20_000, seed), { name: `voice-${seed}.webm` })));
    const start = t.world.now;
    // Each is a few round trips: well within a want's wait (`wantWaitMs`), which a busy answer would cost.
    await t.world.until(() => sent.every(s => t.done(bob, id, s.messageId)), 60_000);
    expect(t.world.now - start).toBeLessThan(GROUP_FILE_LIMITS.wantWaitMs / 2);
    for (const s of sent) expect(sha(t.got(bob, id, s.messageId).bytes!)).toBe(s.meta.d);
    // Bob's app asked Alice for the next file only once the one before had come.
    expect(t.seen.filter(s => s.from === "alice" && s.to === "bob" && s.frame.t === "group-want-no")).toEqual([]);
    expect(t.seen.filter(s => s.from === "bob" && s.frame.t === "group-want")).toHaveLength(5);
  });

  it("the next file's ask that overtakes the word that the last one checked out is not answered busy", async () => {
    const t = new FilesWorld();
    const { peers: [alice, bob], id } = await t.mesh(["alice", "bob"]);
    const sent = await Promise.all([1, 2, 3].map(seed => t.send(alice, id, pattern(20_000, seed), { name: `voice-${seed}.webm` })));
    // Bob's `pf-done` reaches Alice half a second late (files/3 and the group's frames are two channels): his next
    // `group-want` comes while her transfer still waits for it.
    const late = (from: Peer, _to: Peer, frame: Record<string, unknown>) => from === bob && frame.t === "pf-done";
    const start = t.world.now;
    t.hold = late;
    while (!sent.every(s => t.done(bob, id, s.messageId)) && t.world.now - start < 60_000) {
      await t.world.run(500);
      t.release(id);
      t.hold = late;
    }
    expect(t.world.now - start).toBeLessThan(GROUP_FILE_LIMITS.wantWaitMs / 2);
    expect(t.seen.filter(s => s.from === "alice" && s.to === "bob" && s.frame.t === "group-want-no")).toEqual([]);
  });

  it(`a file over ${GROUP_FILE_LIMITS.autoBytes / 1024 / 1024} MiB waits for a Download, then comes; a smaller one comes by itself`, async () => {
    const t = new FilesWorld();
    const { peers: [alice, bob], id } = await t.mesh(["alice", "bob"]);
    const big = await t.send(alice, id, pattern(GROUP_FILE_LIMITS.autoBytes + 1, 4), { name: "film.bin" });
    const small = await t.send(alice, id, pattern(GROUP_FILE_LIMITS.autoBytes, 6), { name: "photo.bin" });
    // A few round trips a simulated second here: 8 MiB takes a few simulated minutes.
    await t.world.until(() => t.done(bob, id, small.messageId), 10 * 60_000);
    expect(t.got(bob, id, big.messageId)).toMatchObject({ transfer: { state: "transferring", stage: "asking" }, bytes: undefined });
    expect(t.seen.filter(s => s.frame.t === "group-want").map(s => s.frame.id)).toEqual([small.messageId]);
    await bob.groups.downloadFile(t.got(bob, id, big.messageId).message!.file!.id);
    await t.world.until(() => t.done(bob, id, big.messageId), 10 * 60_000);
    expect(sha(t.got(bob, id, big.messageId).bytes!)).toBe(big.meta.d);
    // Asked for, it does not count toward what the group fetches by itself.
    expect(t.files.get(bob)!.store.records.get(t.got(bob, id, big.messageId).message!.file!.id)!.group).toMatchObject({ asked: true });
  });

  it("on hubs, a file only its author holds says so to a member with no edge to the author, and comes once a hub has it", { timeout: 600_000 }, async () => {
    const t = new FilesWorld();
    const { peers, id } = await t.onHubs(20, [2, 5]);
    const [author, reader, hub] = [peers[1], peers[8], peers[2]];
    for (const h of [peers[2], peers[5]]) t.files.get(h)!.settings.autoDownloads = false;
    const { messageId, meta } = await t.send(author, id, pattern(50_000, 3));
    // Its hubs, which do not fetch it by themselves, say they do not hold it: only its author does, out of the reader's reach.
    await t.world.until(() => t.got(reader, id, messageId).transfer?.stage === "waiting", 5 * 60_000);
    expect(t.got(reader, id, messageId).transfer).toMatchObject({ state: "transferring", stage: "waiting", wait: "author", note: "Nobody you are connected to has this file yet, and its sender is not one of them" });
    // The author is not asked: the reader has no edge with it.
    expect(t.seen.filter(s => s.from === reader.name && s.frame.t === "group-want").map(s => s.to)).not.toContain(author.name);
    // A hub's Download brings it to the hub, which says it holds it: the reader gets it from there.
    await hub.groups.downloadFile(t.got(hub, id, messageId).message!.file!.id);
    await t.world.until(() => t.done(reader, id, messageId), 10 * 60_000);
    expect(sha(t.got(reader, id, messageId).bytes!)).toBe(meta.d);
  });

  it("a member who leaves keeps none of the group's files: they go with its history, not when the admin has heard", async () => {
    const t = new FilesWorld();
    const { peers: [alice, bob, carol], id } = await t.mesh(["alice", "bob", "carol"]);
    const theirs = await t.send(alice, id, pattern(40_000, 2), { name: "plans.bin" });
    const mine = await t.send(bob, id, pattern(30_000, 3), { name: "reply.bin" });
    await t.world.until(() => [alice, bob, carol].every(p => t.done(p, id, theirs.messageId) && t.done(p, id, mine.messageId)), 5 * 60_000);
    const { store, transfers } = t.files.get(bob)!;
    expect(store.bytes.size).toBe(2);
    // The admin is away: its commit taking bob out does not come back, and the leave waits for it for a week.
    alice.online = false;
    await t.world.run(5_000);
    await bob.groups.leave(id);
    await t.world.run(60_000);
    expect(bob.messages.filter(m => m.linkId === `group:${id}`)).toEqual([]);
    expect([...store.records.keys()]).toEqual([]);
    expect([...store.bytes.keys()]).toEqual([]);
    expect([...transfers.keys()]).toEqual([]);
  });

  it.each([
    ["every byte of a picture is here and its sum has not come", 200_000, (frame: Record<string, unknown>) => frame.t === "pf-sum"],
    ["the first 64 KiB of a file are here", 600_000, (frame: Record<string, unknown>) => frame.t === "pf-data" && (frame.offset as number) >= 64 * 1024],
  ])("a member who leaves while a file is coming keeps none of its bytes: %s", async (_, size, held) => {
    const t = new FilesWorld();
    const { peers: [alice, bob], id } = await t.mesh(["alice", "bob", "carol"]);
    t.hold = (from, to, frame) => from === alice && to === bob && held(frame);
    const { messageId } = await t.send(alice, id, pattern(size, 21), { name: "picture.jpg" });
    const here = Math.min(size, 64 * 1024);
    await t.world.until(() => (t.got(bob, id, messageId).transfer?.transferred ?? 0) >= here, 60_000);
    const { store } = t.files.get(bob)!;
    await bob.groups.leave(id);
    await t.world.run(60_000);
    expect([...store.records.keys()]).toEqual([]);
    expect([...store.bytes.keys()]).toEqual([]);
  });

  it("a file that is coming is cancelled: nobody is asked for it again, what came is deleted, and a Download brings it whole", async () => {
    const t = new FilesWorld();
    const { peers: [alice, bob], id } = await t.mesh(["alice", "bob"]);
    const size = 600_000, cut = 256 * 1024;
    // The bytes stop past the first 256 KiB: the transfer is under way when its person cancels it.
    t.hold = (from, to, frame) => from === alice && to === bob && frame.t === "pf-data" && (frame.offset as number) >= cut;
    const { messageId, meta } = await t.send(alice, id, pattern(size, 13));
    await t.world.until(() => (t.got(bob, id, messageId).transfer?.transferred ?? 0) >= cut, 60_000);
    const fileId = t.got(bob, id, messageId).message!.file!.id, files = t.files.get(bob)!;
    expect(files.store.records.get(fileId)!.group).toMatchObject({ auto: true });
    await bob.groups.haltFile(fileId);
    expect(files.transfers.get(fileId)).toEqual({ state: "transferring", stage: "asking", transferred: 0, size, direction: "in" });
    expect(t.seen.filter(s => s.from === "bob" && s.frame.t === "pf-refuse").map(s => s.frame.why)).toEqual(["cancelled"]);
    const wants = () => t.seen.filter(s => s.from === "bob" && s.frame.t === "group-want").length;
    expect(wants()).toBe(1);
    t.release(id);
    await t.world.run(3 * 60_000);
    // It stays stopped: nothing asked, nothing stored, and not counted as fetched by itself.
    expect(wants()).toBe(1);
    expect(t.got(bob, id, messageId)).toMatchObject({ transfer: { state: "transferring", stage: "asking" }, bytes: undefined });
    expect(files.store.records.get(fileId)!.group).toEqual({ message: messageId, author: t.key(alice, id) });
    // After a restart too.
    await t.restart(bob);
    await t.world.run(3 * 60_000);
    expect(wants()).toBe(1);
    expect(t.got(bob, id, messageId)).toMatchObject({ transfer: { state: "transferring", stage: "asking" }, bytes: undefined });
    await bob.groups.downloadFile(fileId);
    await t.world.until(() => t.done(bob, id, messageId), 5 * 60_000);
    expect(sha(t.got(bob, id, messageId).bytes!)).toBe(meta.d);
    expect(t.seen.filter(s => s.from === "bob" && s.frame.t === "pf-accept").at(-1)!.frame.offset).toBe(0);
  });

  it("a file that is coming is paused: what came stays, and Resume goes on from there", async () => {
    const t = new FilesWorld();
    const { peers: [alice, bob], id } = await t.mesh(["alice", "bob"]);
    const size = 600_000, cut = 256 * 1024;
    t.hold = (from, to, frame) => from === alice && to === bob && frame.t === "pf-data" && (frame.offset as number) >= cut;
    const { messageId, meta } = await t.send(alice, id, pattern(size, 17));
    await t.world.until(() => (t.got(bob, id, messageId).transfer?.transferred ?? 0) >= cut, 60_000);
    const fileId = t.got(bob, id, messageId).message!.file!.id;
    await bob.groups.haltFile(fileId, true);
    expect(t.files.get(bob)!.transfers.get(fileId)).toEqual({ state: "transferring", stage: "paused", pausedBy: "me", transferred: cut, size, direction: "in" });
    t.release(id);
    await t.world.run(3 * 60_000);
    expect(t.seen.filter(s => s.from === "bob" && s.frame.t === "group-want").length).toBe(1);
    expect(t.got(bob, id, messageId).transfer).toMatchObject({ stage: "paused" });
    expect(t.got(bob, id, messageId).bytes!.length).toBe(cut);
    await bob.groups.downloadFile(fileId);
    await t.world.until(() => t.done(bob, id, messageId), 5 * 60_000);
    expect(sha(t.got(bob, id, messageId).bytes!)).toBe(meta.d);
    expect(t.seen.filter(s => s.from === "bob" && s.frame.t === "pf-accept").at(-1)!.frame.offset).toBe(cut);
    // Cancel and pause leave a file that is all here alone.
    await bob.groups.haltFile(fileId);
    expect(t.done(bob, id, messageId)).toBe(true);
  });

  it("a paused file still reads paused after a restart, with what came, and Resume goes on from there", async () => {
    const t = new FilesWorld();
    const { peers: [alice, bob], id } = await t.mesh(["alice", "bob"]);
    const size = 600_000, cut = 256 * 1024;
    t.hold = (from, to, frame) => from === alice && to === bob && frame.t === "pf-data" && (frame.offset as number) >= cut;
    const { messageId, meta } = await t.send(alice, id, pattern(size, 18));
    await t.world.until(() => (t.got(bob, id, messageId).transfer?.transferred ?? 0) >= cut, 60_000);
    const fileId = t.got(bob, id, messageId).message!.file!.id;
    await bob.groups.haltFile(fileId, true);
    t.release(id);
    await t.restart(bob);
    await t.world.run(60_000);
    const paused = { state: "transferring", stage: "paused", pausedBy: "me", transferred: cut, size, direction: "in" };
    expect(t.files.get(bob)!.transfers.get(fileId)).toEqual(paused);
    expect(t.got(bob, id, messageId).bytes!.length).toBe(cut);
    // Nothing is asked for it meanwhile, after the restart either.
    const wants = () => t.seen.filter(s => s.from === "bob" && s.frame.t === "group-want").length;
    const asked = wants();
    await t.world.run(3 * 60_000);
    expect(wants()).toBe(asked);
    await bob.groups.downloadFile(fileId);
    await t.world.until(() => t.done(bob, id, messageId), 5 * 60_000);
    expect(sha(t.got(bob, id, messageId).bytes!)).toBe(meta.d);
    expect(t.seen.filter(s => s.from === "bob" && s.frame.t === "pf-accept").at(-1)!.frame.offset).toBe(cut);
    // Resumed, it is no longer paused after another restart.
    await t.restart(bob);
    expect(t.done(bob, id, messageId)).toBe(true);
  });

  it("after a start, files all here show no transfer, so the engine's state does not grow with them; one still coming does", async () => {
    const t = new FilesWorld();
    const { peers: [alice, bob], id } = await t.mesh(["alice", "bob"]);
    const held = [];
    for (let i = 0; i < 3; i++) held.push(await t.send(alice, id, pattern(20_000, 30 + i), { name: `h${i}.bin` }));
    await t.world.until(() => held.every(({ messageId }) => t.done(bob, id, messageId)), 60_000);
    // Alice's device serves nothing for now: the next file is still coming to Bob's when both apps start again.
    t.files.get(alice)!.settings.serveFiles = false;
    const coming = await t.send(alice, id, pattern(20_000, 40), { name: "late.bin" });
    await t.world.run(5_000);
    await t.restart(alice);
    await t.restart(bob);
    const late = t.got(bob, id, coming.messageId).message!.file!.id;
    expect([...t.files.get(alice)!.transfers.keys()]).toEqual([]);
    expect([...t.files.get(bob)!.transfers.keys()]).toEqual([late]);
    for (const { messageId } of held) {
      expect(t.got(bob, id, messageId).transfer).toBeUndefined();
      expect(t.done(bob, id, messageId)).toBe(true);
    }
    t.files.get(alice)!.settings.serveFiles = true;
    await t.world.until(() => t.done(bob, id, coming.messageId), 3 * 60_000);
    expect(sha(t.got(bob, id, coming.messageId).bytes!)).toBe(coming.meta.d);
    expect([...t.files.get(bob)!.transfers.keys()]).toEqual([late]);
  });

  it("a file fetched or sent in this run is said done in one state, then shows no transfer: its record says it is done", async () => {
    const t = new FilesWorld();
    const { peers: [alice, bob], id } = await t.mesh(["alice", "bob"]);
    const sent = [];
    for (let i = 0; i < 3; i++) sent.push(await t.send(alice, id, pattern(20_000, 70 + i), { name: `d${i}.bin` }));
    await t.world.until(() => sent.every(({ messageId }) => t.done(bob, id, messageId)), 60_000);
    // Done in the next state each engine sends (the CLI's `file.done`); none in the states after it.
    for (const peer of [alice, bob]) {
      const files = t.files.get(peer)!;
      expect([...files.brief.values()].map(view => view.state)).toEqual(["done", "done", "done"]);
      t.sent(peer);
      expect([...files.transfers.keys()]).toEqual([]);
    }
    for (const { messageId, meta } of sent) {
      expect(t.got(bob, id, messageId).transfer).toBeUndefined();
      expect(t.files.get(bob)!.store.records.get(t.got(bob, id, messageId).message!.file!.id)!.transfer).toMatchObject({ state: "done" });
      expect(sha(t.got(bob, id, messageId).bytes!)).toBe(meta.d);
    }
  });

  it("a file that waits for a Download is said in one state, then shows no transfer, nor after a start: its record says it waits", async () => {
    const t = new FilesWorld();
    const { peers: [alice, bob], id } = await t.mesh(["alice", "bob"]);
    const files = t.files.get(bob)!;
    files.settings.autoDownloads = false;
    const sent = [];
    for (let i = 0; i < 5; i++) sent.push(await t.send(alice, id, pattern(20_000, 50 + i), { name: `w${i}.bin` }));
    await t.world.run(5_000);
    const ids = sent.map(({ messageId }) => t.got(bob, id, messageId).message!.file!.id);
    // The next state the engine sends says each waits (the CLI's `file.offered`); the states after it carry none of them.
    expect([...files.brief.keys()].sort()).toEqual([...ids].sort());
    t.sent(bob);
    expect([...files.transfers.keys()]).toEqual([]);
    for (const { messageId } of sent) expect(t.got(bob, id, messageId)).toMatchObject({ transfer: { state: "transferring", stage: "asking" }, bytes: undefined });
    await t.restart(bob);
    await t.world.run(5_000);
    expect([...files.transfers.keys()]).toEqual([]);
    expect(files.brief.size).toBe(0);
    for (const { messageId } of sent) expect(t.got(bob, id, messageId)).toMatchObject({ transfer: { state: "transferring", stage: "asking" }, bytes: undefined });
    // Each still comes when its person asks: then it shows how it comes, as before.
    await bob.groups.downloadFile(ids[0]);
    expect(files.transfers.get(ids[0])).toMatchObject({ state: "transferring" });
    await t.world.until(() => t.done(bob, id, sent[0].messageId), 60_000);
    expect(sha(t.got(bob, id, sent[0].messageId).bytes!)).toBe(sent[0].meta.d);
  });

  it("a file past what the group fetches by itself shows no transfer once a state carried it, nor after a start", async () => {
    limits.autoBytesPerGroup = 50_000;
    const t = new FilesWorld();
    const { peers: [alice, bob], id } = await t.mesh(["alice", "bob"]);
    const files = t.files.get(bob)!;
    const sent = [];
    for (let i = 0; i < 4; i++) sent.push(await t.send(alice, id, pattern(20_000, 60 + i), { name: `p${i}.bin` }));
    await t.world.until(() => sent.slice(0, 2).every(({ messageId }) => t.done(bob, id, messageId)), 60_000);
    t.sent(bob);
    const over = sent.slice(2).map(({ messageId }) => t.got(bob, id, messageId).message!.file!.id);
    expect([...files.transfers.keys()].filter(key => over.includes(key))).toEqual([]);
    for (const { messageId } of sent.slice(2)) expect(t.got(bob, id, messageId)).toMatchObject({ transfer: { stage: "asking" }, bytes: undefined });
    await t.restart(bob);
    await t.world.run(5_000);
    expect([...files.transfers.keys()]).toEqual([]);
    for (const { messageId } of sent.slice(2)) expect(t.got(bob, id, messageId)).toMatchObject({ transfer: { stage: "asking" }, bytes: undefined });
  });

  for (const restart of [false, true]) {
    it(`automatic downloads turned off stop the files chosen by themselves that are not here yet${restart ? ", after a restart too" : ""}`, async () => {
      const t = new FilesWorld();
      const { peers: [alice, bob], id } = await t.mesh(["alice", "bob"]);
      // Alice's device serves nothing for now: Bob's waits for a holder.
      t.files.get(alice)!.settings.serveFiles = false;
      const sent = [];
      for (let i = 0; i < 3; i++) sent.push(await t.send(alice, id, pattern(64 * 1024, 20 + i), { name: `n${i}.bin` }));
      await t.world.run(5_000);
      for (const { messageId } of sent) expect(t.got(bob, id, messageId).transfer).toMatchObject({ state: "transferring", stage: "waiting" });
      t.files.get(bob)!.settings.autoDownloads = false;
      // Turned off in the running app (the engine tells the groups), or off when the app starts on what it kept.
      if (restart) await t.restart(bob); else await bob.groups.autoDownloadsOff();
      t.files.get(alice)!.settings.serveFiles = true;
      await t.world.run(3 * 60_000);
      for (const { messageId } of sent) {
        const { message, transfer, bytes } = t.got(bob, id, messageId);
        expect(transfer).toEqual({ state: "transferring", stage: "asking", transferred: 0, size: 64 * 1024, direction: "in" });
        expect(bytes).toBeUndefined();
        expect(t.files.get(bob)!.store.records.get(message!.file!.id)!.group).toEqual({ message: messageId, author: t.key(alice, id) });
      }
      // Each still comes when its person asks.
      await bob.groups.downloadFile(t.got(bob, id, sent[0].messageId).message!.file!.id);
      await t.world.until(() => t.done(bob, id, sent[0].messageId), 60_000);
      expect(t.done(bob, id, sent[1].messageId)).toBe(false);
    });
  }
});

describe("the files of a group this device no longer has", { timeout: 120_000 }, () => {
  /** A file of `groupId` as an earlier run kept it: its record and its bytes. */
  const leftOver = async (store: MemoryFiles, groupId: string) => {
    const id = groupFileId(groupId, "in"), bytes = pattern(4_000, 9);
    store.bytes.set(id, bytes);
    await store.put({ id, linkId: `group:${groupId}`, direction: "in", digest: sha(bytes), createdAt: 1,
      metadata: { name: "old.bin", size: bytes.length, mime: "application/octet-stream", timestamp: 1 },
      transfer: { state: "done", transferred: bytes.length, size: bytes.length }, group: { message: "m1", author: "someone" } });
    return id;
  };

  it("go at start with their bytes, and the files of the groups it has stay", async () => {
    const t = new FilesWorld();
    const { peers: [alice, bob], id } = await t.mesh(["alice", "bob"]);
    const { messageId, meta } = await t.send(alice, id, pattern(50_000, 4));
    await t.world.until(() => t.done(bob, id, messageId), 60_000);
    const store = t.files.get(bob)!.store, here = t.got(bob, id, messageId).message!.file!.id;
    // A community left on a version whose Leave kept its files: no group stored here names them.
    const gone = await leftOver(store, "gone-community");
    await t.restart(bob);
    expect(store.records.has(gone)).toBe(false);
    expect(store.bytes.has(gone)).toBe(false);
    expect(sha(store.bytes.get(here)!)).toBe(meta.d);
    expect(t.done(bob, id, messageId)).toBe(true);
  });

  it("stay for a group it was removed from, whose history is kept", async () => {
    const t = new FilesWorld();
    const { peers: [alice, bob], id } = await t.mesh(["alice", "bob"]);
    const { messageId, meta } = await t.send(alice, id, pattern(50_000, 5));
    await t.world.until(() => t.done(bob, id, messageId), 60_000);
    await alice.groups.remove(id, t.key(bob, id));
    await t.world.until(() => t.world.view(bob, id)?.status === "removed", 60_000);
    await t.restart(bob);
    expect(t.world.view(bob, id)?.status).toBe("removed");
    const { message, bytes } = t.got(bob, id, messageId);
    expect(t.files.get(bob)!.store.records.has(message!.file!.id)).toBe(true);
    expect(sha(bytes!)).toBe(meta.d);
    expect(t.done(bob, id, messageId)).toBe(true);
  });

  // A member removed while a file came (or was paused) kept it "coming" for good: Resume was taken, and it read
  // "Nobody you are connected to has this file yet", though no holder serves a member out of the roster.
  it("not here yet, of a group it was removed from, stop coming and say why, and Download says why too", async () => {
    const t = new FilesWorld();
    const { peers: [alice, bob, carol], id } = await t.mesh(["alice", "bob", "carol"]);
    for (const p of [bob, carol]) t.files.get(p)!.settings.autoDownloads = false;
    // Carol's offers never come: her Download stays asked of a holder.
    t.hold = (_from, to, frame) => to === carol && frame.t === "pf-offer";
    const asked = await t.send(alice, id, pattern(60_000, 11), { name: "asked.bin" });
    const paused = await t.send(alice, id, pattern(60_000, 12), { name: "paused.bin" });
    await t.world.until(() => [asked, paused].every(s => !!t.got(carol, id, s.messageId).message?.file), 60_000);
    const askedId = t.got(carol, id, asked.messageId).message!.file!.id, pausedId = t.got(carol, id, paused.messageId).message!.file!.id;
    await carol.groups.downloadFile(askedId);
    await carol.groups.downloadFile(pausedId);
    await carol.groups.haltFile(pausedId, true);
    expect(t.got(carol, id, paused.messageId).transfer).toMatchObject({ stage: "paused" });

    await alice.groups.remove(id, t.key(carol, id));
    await t.world.until(() => t.world.view(carol, id)?.status === "removed", 60_000);
    const reason = t.world.view(carol, id)!.statusReason ?? "You were removed from this group";
    await t.world.run(2 * GROUP_FILE_LIMITS.wantWaitMs);
    expect(t.got(carol, id, asked.messageId).transfer).toMatchObject({ state: "failed", direction: "in", retry: false, error: reason });
    expect(t.files.get(carol)!.store.records.get(askedId)!.transfer).toMatchObject({ state: "failed", error: reason });
    for (const fileId of [askedId, pausedId]) await expect(carol.groups.downloadFile(fileId)).rejects.toThrow(reason);
    // Started again: the file that stopped still says why, and asks nobody.
    const from = t.seen.length;
    await t.restart(carol);
    await t.world.run(2 * GROUP_FILE_LIMITS.wantWaitMs);
    expect(t.got(carol, id, asked.messageId).transfer).toMatchObject({ state: "failed", retry: false, error: reason });
    expect(t.seen.slice(from).filter(s => s.from === "carol" && s.frame.t === "group-want")).toEqual([]);
  });

  it("stay on a copy that must stay as it is (limited mode)", async () => {
    const t = new FilesWorld();
    const { peers: [, bob] } = await t.mesh(["alice", "bob"]);
    const store = t.files.get(bob)!.store, gone = await leftOver(store, "gone-community");
    await bob.groups.load(true);
    expect(store.records.has(gone)).toBe(true);
    expect(store.bytes.has(gone)).toBe(true);
  });
});

describe("a file in a community", { timeout: 120_000 }, () => {
  it("goes from its author to the hubs, which hold it and serve the members with no edge to the author", async () => {
    const t = new FilesWorld();
    const admin = t.add("admin");
    const id = await admin.groups.create("Open door");
    const link = await admin.groups.enableLink(id);
    const others = Array.from({ length: 5 }, (_, i) => t.add(`p${i}`));
    for (const p of others) await p.groups.joinByLink(`https://app.ghostly.tools/#/join/${link}`);
    await t.world.until(() => others.every(p => t.world.member(p, id)), 10 * 60_000);
    await t.world.run(30_000);
    const everyone = [admin, ...others], hubs = everyone.filter(p => p.groups.communities.isHub(id)), members = everyone.filter(p => !hubs.includes(p));
    expect(members.length).toBeGreaterThanOrEqual(2);
    const [author, ...readers] = members;
    const { messageId, meta } = await t.send(author, id, pattern(120_000, 8), { name: "minutes.txt", mime: "text/plain" });
    await t.world.until(() => everyone.every(p => t.done(p, id, messageId)), 5 * 60_000);
    for (const p of everyone) expect(sha(t.got(p, id, messageId).bytes!)).toBe(meta.d);
    // A member's edges go to hubs only: what it got came from a hub, never over an edge it does not have.
    for (const reader of readers) {
      const from = t.seen.filter(s => s.to === reader.name && s.frame.t === "pf-offer").map(s => s.from);
      expect(from.length).toBeGreaterThan(0);
      expect(from.every(name => hubs.some(h => h.name === name))).toBe(true);
    }
  });

  it("a member whose device hears a file's Delete for everyone while it takes its announcement keeps nothing of the file", async () => {
    const t = new FilesWorld();
    const admin = t.add("admin");
    const id = await admin.groups.create("Open door");
    const link = await admin.groups.enableLink(id);
    const others = Array.from({ length: 3 }, (_, i) => t.add(`p${i}`));
    for (const p of others) await p.groups.joinByLink(`https://app.ghostly.tools/#/join/${link}`);
    await t.world.until(() => others.every(p => t.world.member(p, id)), 10 * 60_000);
    await t.world.run(30_000);
    const members = [admin, ...others].filter(p => !p.groups.communities.isHub(id));
    expect(members.length).toBeGreaterThanOrEqual(2);
    const [author, reader] = members;
    // The reader's room for files is read slowly (real I/O): its author's removal lands while it is read.
    const store = t.files.get(reader)!.store, desk = reader.groups.files!, announced = desk.announced.bind(desk);
    let messageId: string | undefined, removing: Promise<void> | undefined;
    desk.announced = (groupId, m, me) => { messageId ??= m.id; return announced(groupId, m, me); };
    store.room = async () => { if (!removing) { removing = reader.groups.removed(id, messageId!); await removing; } return null; };
    await t.send(author, id, pattern(120_000, 12));
    await t.world.until(() => !!removing, 5 * 60_000);
    await t.world.run(30_000);
    expect(t.got(reader, id, messageId!).message).toBeUndefined();
    expect([...store.records.values()]).toEqual([]);
    expect(store.bytes.size).toBe(0);
    // Not asked for again.
    const from = t.seen.length;
    await t.world.run(60_000);
    expect(t.seen.slice(from).filter(s => s.from === reader.name && s.frame.t === "group-want")).toEqual([]);
  });

  it("the same bytes a member sends twice at once are two files, each reaching everyone, and no copy is left over", async () => {
    const t = new FilesWorld();
    const admin = t.add("admin");
    const id = await admin.groups.create("Open door");
    const link = await admin.groups.enableLink(id);
    const others = Array.from({ length: 3 }, (_, i) => t.add(`p${i}`));
    for (const p of others) await p.groups.joinByLink(`https://app.ghostly.tools/#/join/${link}`);
    await t.world.until(() => others.every(p => t.world.member(p, id)), 10 * 60_000);
    await t.world.run(30_000);
    const everyone = [admin, ...others], author = others.find(p => !p.groups.communities.isHub(id)) ?? others[0];
    const bytes = pattern(120_000, 26);
    const [a, b] = await Promise.all([t.send(author, id, bytes, { name: "a.bin" }), t.send(author, id, bytes, { name: "b.bin" })]);
    for (const sent of [a, b]) expect(t.got(author, id, sent.messageId)).toMatchObject({ message: { file: { id: sent.fileId } }, transfer: { state: "done" } });
    await t.world.until(() => everyone.every(p => t.done(p, id, a.messageId) && t.done(p, id, b.messageId)), 5 * 60_000);
    for (const p of everyone) for (const sent of [a, b]) expect(sha(t.got(p, id, sent.messageId).bytes!)).toBe(sent.meta.d);
    expect([...t.files.get(author)!.store.records.keys()].sort()).toEqual([a.fileId, b.fileId].sort());
  });

  it("each holder's group-have goes to the group but takes no place in what a member back from away gets", async () => {
    const t = new FilesWorld();
    const admin = t.add("admin");
    const id = await admin.groups.create("Open door");
    const link = await admin.groups.enableLink(id);
    const others = Array.from({ length: 4 }, (_, i) => t.add(`p${i}`));
    for (const p of others) await p.groups.joinByLink(`https://app.ghostly.tools/#/join/${link}`);
    await t.world.until(() => others.every(p => t.world.member(p, id)), 10 * 60_000);
    await t.world.run(30_000);
    const everyone = [admin, ...others], [author] = others, holders = everyone.filter(p => p !== author);
    const session = (p: Peer) => p.groups.communities.session(id)!;
    const stored = new Map(everyone.map(p => [p, session(p).state.store.length]));
    const said = new Map(everyone.map(p => [p, session(p).state.seq]));
    const { messageId } = await t.send(author, id, pattern(40_000, 7), { name: "photo.jpg", mime: "image/jpeg" });
    await t.world.until(() => everyone.every(p => t.done(p, id, messageId)), 5 * 60_000);
    // Past a minute: every holder said it holds the file (one more frame of its own), and no one kept that frame.
    await t.world.run(2 * 60_000);
    for (const p of holders) expect(session(p).state.seq).toBeGreaterThan(said.get(p)!);
    for (const p of everyone) expect(session(p).state.store.length - stored.get(p)!).toBe(1);
  });

  it("a member who leaves keeps none of the community's files, and none is left after the app starts again", async () => {
    const t = new FilesWorld();
    const admin = t.add("admin");
    const id = await admin.groups.create("Open door");
    const link = await admin.groups.enableLink(id);
    const others = Array.from({ length: 3 }, (_, i) => t.add(`p${i}`));
    for (const p of others) await p.groups.joinByLink(`https://app.ghostly.tools/#/join/${link}`);
    await t.world.until(() => others.every(p => t.world.member(p, id)), 10 * 60_000);
    await t.world.run(30_000);
    const [author, reader] = others;
    const theirs = await t.send(author, id, pattern(40_000, 5), { name: "minutes.bin" });
    const mine = await t.send(reader, id, pattern(30_000, 6), { name: "answer.bin" });
    await t.world.until(() => t.done(reader, id, theirs.messageId) && t.done(reader, id, mine.messageId), 5 * 60_000);
    const { store, transfers } = t.files.get(reader)!;
    expect(store.bytes.size).toBe(2);
    await reader.groups.leave(id);
    await t.world.run(60_000);
    expect(t.world.view(reader, id)).toBeUndefined();
    expect(reader.messages.filter(m => m.linkId === `group:${id}`)).toEqual([]);
    expect([...store.records.keys()]).toEqual([]);
    expect([...store.bytes.keys()]).toEqual([]);
    expect([...transfers.keys()]).toEqual([]);
    await t.world.restart(reader);
    expect([...store.records.keys()]).toEqual([]);
  });

  // A member whose join lost a race ("Asking to be let in again…") is out only for a moment: its files stopped for good,
  // what came of them went, and they read failed with no Ask again, still so once it was back in, until the app restarted.
  it("still coming while its member is let in again after a lost race keep coming, and arrive once it is back in", async () => {
    const t = new FilesWorld();
    const admin = t.add("admin");
    const id = await admin.groups.create("Open door");
    const link = await admin.groups.enableLink(id);
    const others = Array.from({ length: 3 }, (_, i) => t.add(`p${i}`));
    for (const p of others) await p.groups.joinByLink(`https://app.ghostly.tools/#/join/${link}`);
    await t.world.until(() => others.every(p => t.world.member(p, id)), 10 * 60_000);
    await t.world.run(30_000);
    const [author, reader] = others;
    t.files.get(reader)!.settings.autoDownloads = false;
    // The reader's offers wait on the way: its Download stays asked of a holder.
    t.hold = (_from, to, frame) => to === reader && frame.t === "pf-offer";
    const { messageId, meta } = await t.send(author, id, pattern(60_000, 13), { name: "asked.bin" });
    await t.world.until(() => !!t.got(reader, id, messageId).message?.file, 60_000);
    await reader.groups.downloadFile(t.got(reader, id, messageId).message!.file!.id);

    // Lost, as `adopt` leaves it when the branch it follows drops its join (held so here: the reader is still in this
    // roster, so the next branch choice would take it back at once); then back in.
    // Its session is made again as it is saved, so the reader's sessions are held lost on their class.
    const proto = Object.getPrototypeOf(reader.groups.communities.session(id)!), status = Object.getOwnPropertyDescriptor(proto, "status")!;
    const me = t.key(reader, id);
    Object.defineProperty(proto, "status", { configurable: true, get() { return this.myKey === me ? "lost" : status.get!.call(this); } });
    try {
      await t.world.run(2 * GROUP_FILE_LIMITS.wantWaitMs);
      expect(t.got(reader, id, messageId).transfer).not.toMatchObject({ state: "failed" });
    } finally { Object.defineProperty(proto, "status", status); }
    expect(t.world.view(reader, id)!.status).toBe("active");
    t.release(id);
    await t.world.until(() => t.done(reader, id, messageId), 5 * 60_000);
    expect(sha(t.got(reader, id, messageId).bytes!)).toBe(meta.d);
  });
});
