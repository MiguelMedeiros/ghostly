import { fromBase64Url, toBase64Url } from "./bytes";
import { formatFileSize, sanitizeFileName, sanitizeMime, type FileInfo } from "./files";
import { pairedReplyAuthor, readReply, wireReply } from "./replies";
import { readForwarded } from "./forwards";
import { isChatAppId } from "./pairedApps";
import { parseVideoMeta } from "./video";
import { parseImageMeta } from "./image";
import { parseVoiceMeta } from "./voice";

/**
 * files/3 (WISP 501, revision 0.3): files of any size in a chat, offered before they are sent, sent with
 * many chunks in flight, resumed from the last confirmed byte after a drop, a transport switch or a
 * restart, and checked against the sender's SHA-256 once stored.
 *
 * One `ChatFiles` per chat lives as long as the app does, across sessions: `attach` when a session that
 * agreed `files/3` is open, `detach` when it goes. Records (`FileTransferRecord`) are the state that
 * survives a restart; the host keeps them and hands them back with `restore`.
 *
 * Frames (authenticated JSON on the paired session):
 *
 *   sender → receiver  pf-offer {id,name,mime,size,ts,voice?,video?,image?,r?,fw?,app?,paused?}  pf-data {id,offset,data}
 *                      pf-sum {id,size,digest}  pf-abort {id}
 *   receiver → sender  pf-accept {id,offset}  pf-wait {id,why}  pf-got {id,offset}  pf-done {id}
 *                      pf-refuse {id,why,room?}
 *   both               pf-room {max}
 *
 * The offer is repeated on every session until the transfer ends, so every answer is idempotent: the
 * receiver says where it stands (accept from an offset, wait, done, refuse) and the sender goes on from
 * there. Nothing but the offset a receiver confirms moves a sender forward. A receiver may say `pf-accept`
 * again at any time (nothing arrived for a while, or its person asked again): the sender goes on from that offset.
 * What a sender sends again that way is bounded (`FILE_LIMITS.resendBytes`, and the host's `resend`): past it the
 * sender ends the transfer.
 */

export const FILE_LIMITS = {
  /** Bytes in one `pf-data` frame: a frame stays far below the 60 KiB a session carries. */
  chunkBytes: 16 * 1024,
  /** Bytes a sender has sent and not seen confirmed, at most: throughput is this per round trip. */
  windowBytes: 1024 * 1024,
  /**
   * Bytes all of a chat's files have sent and not seen confirmed, together, at most. Three files' windows at once were 3 MiB, and
   * as base64 text past what a session's receive queue holds (`SESSION_RECEIVE_PENDING`, 3.75 MiB).
   */
  chatWindowBytes: 2 * 1024 * 1024,
  /**
   * What a chat's files have in flight is sized by the path (`ChatFiles.paced`), down to this. A fixed 1 MiB on a 5 Mbit/s
   * uplink queued 1.8 s ahead of every text, ring and hang-up of the sender's in that chat, and of its voice in a call.
   */
  minWindowBytes: 64 * 1024,
  /** How much longer than the shortest round trip seen a confirm may take, by the queue the files keep on the path. */
  queueMs: 50,
  /**
   * On a long path, the queue a confirm may show is this share of the shortest round trip, when that is more than `queueMs`.
   * A relay's round trip wavers by more than 50 ms on its own: read as the files' queue, it held their window at its
   * floor, 64 KiB per round trip (about 0.1 MiB/s at 600 ms), however fast the path.
   */
  queueOfBase: 0.5,
  /**
   * A shortest round trip no confirm has come close to for this long is measured again, with the queue drained
   * (`ChatFiles.paced`). A path that got longer mid-session (another route, a relay) read as a queue for good before, and
   * held the window at its floor: 0.5 MiB/s where the same path from the start gave 8 MiB/s.
   */
  baseProbeMs: 10_000,
  /**
   * The window is sized by rate as well as by delay (`FilePace.tried`): a window up to this much larger is tried, and
   * kept when it made no queue. On a path whose round trip wavers on its own (a radio's scheduling: 5G, Wi-Fi), the
   * delay rule reads the waver as the files' queue and held the window at its floor, 0.25 MiB/s on a 50 Mbit/s link,
   * where a larger window carried ten times as much with no longer round trip.
   */
  trialGain: 2,
  /**
   * A tried window is kept when its round trip grew by less than this share of the queue it would make on a full link
   * (what it adds, at the rate the path carried). A full link's grows by all of it; a path that only wavers, by none.
   */
  trialPaid: 0.5,
  /**
   * What a trial may add, as queue on a full link at the rate the path carries: a chunk at least, or no trial. A 1 Mbit/s
   * uplink never tries (a chunk is 131 ms there), so its texts keep the delay rule's queue.
   */
  trialQueueMs: 100,
  /**
   * Trials go only where the round trip wavers: its confirms' round trips within a round trip spread by this much
   * (their standard deviation). A full link's own queue keeps them close (493-523 ms behind a relay on 5 Mbit/s); a
   * radio's scheduling spreads them (150-450 ms on 5G). So a slow uplink's texts never wait behind a trial.
   */
  waverMs: 25,
  /** Round trips between two trials that were not kept, at first (it doubles with each, up to 8 times). */
  trialEvery: 4,
  /** A round trip whose rate counts lasts until this many windows were confirmed: one is a coin flip on a wavering path. */
  trialWindows: 4,
  /** A receiver asks its person before taking a file larger than this. */
  askAboveBytes: 25 * 1024 * 1024,
  /** Files taken without asking, per contact, while stored. Past it, every file is asked about. */
  autoAcceptBytesPerPeer: 500 * 1024 * 1024,
  /** Offers from one contact waiting for an answer here. */
  maxWaitingOffers: 16,
  /**
   * Files from one contact not finished here, whatever their state (asked about, taken and waiting their turn, paused,
   * arriving). Only bytes were counted before: offers of 0 bytes were each taken, and 2,500 of them were 2,500
   * messages and records waiting for good.
   */
  maxUnfinishedIncoming: 256,
  /** Files one contact sends at once; accepted ones beyond wait their turn. */
  maxActiveIncoming: 3,
  /**
   * An offer nobody answered ends after this long. So does a file taken here and arriving (`active`, not paused) of which
   * no byte came for this long while a session was open (`ChatFiles.sweep`).
   */
  offerTtlMs: 7 * 24 * 60 * 60 * 1000,
  /**
   * How long after its sender began an offer's week the offer may arrive, and the sender's `pf-abort` at that week's
   * end still read here as the week running out (`ChatFiles.ranOutThere`): a live session delivers it in seconds.
   */
  offerLatencyMs: 60 * 60 * 1000,
  /** While a session is open, its files are swept (`ChatFiles.sweep`) this often. */
  sweepEveryMs: 60 * 60 * 1000,
  /**
   * No answer while something is outstanding: the sender offers again, which puts both sides back in step. Nothing
   * arriving for a file under way: the receiver says again where it stands.
   */
  idleMs: 30_000,
  /**
   * A transfer that has not moved for this long (or not since the app started) offers its person "Send again" or
   * "Ask again". Longer than `idleMs`, so what happens on its own has its turn first.
   */
  stallMs: 60_000,
  /** A receiver makes what it stored durable, and records the point to resume from, this often. */
  checkpointBytes: 8 * 1024 * 1024,
  /**
   * A receiver confirms at least this often while writing, and the file's last bytes at once. Its writes are buffered
   * and done at once, so confirming whenever they were all done too was confirming nearly every chunk: 6,400 confirms for
   * 100 MiB, each a native call and a progress update on both sides. A host that batches them (`batchConfirms`) does not.
   */
  ackEveryBytes: 128 * 1024,
  /**
   * Batched (`ChatFilesHost.batchConfirms`), bytes stored and not confirmed are confirmed this long after the first of
   * them was stored, at most. What a sender has in flight may be no more than `ackEveryBytes` (a window at its floor, one
   * chunk while the path is measured), and bytes waiting here for a confirm are bytes it cannot send: on a slow or
   * wavering path a confirm comes about every this long, as fast as the window needs. A round trip it measures is up to
   * this much longer, well inside the queue it allows (`queueMs`).
   */
  ackWaitMs: 10,
  /** A sender reads its file this much at a time. */
  readBytes: 1024 * 1024,
  /** The session refused a data frame (its send budget was full): the sender looks again after this long. */
  sendRetryMs: 250,
  /**
   * What a sender sends of one file beyond its size (parts sent again after a drop, a restart of the receiver, or a
   * `pf-accept` from an earlier offset): twice the file's size and this much. Past it the sender ends the transfer (WISP 501 § Resume).
   */
  resendBytes: 256 * 1024 * 1024,
} as const;

const ID = /^[A-Za-z0-9_-]{8,64}$/;
const DIGEST = /^[A-Za-z0-9_-]{43}$/;
const DATA = /^[A-Za-z0-9_-]+$/;

export const FILE_FRAMES = new Set(["pf-offer", "pf-accept", "pf-wait", "pf-data", "pf-got", "pf-sum", "pf-done", "pf-refuse", "pf-abort", "pf-room"]);

export type TransferState =
  /** Out: waiting for a session to offer it on. In: accepted, waiting for its turn or for the sender. */
  | "queued"
  /** Out: offered on this session, no answer yet. */
  | "offered"
  /** Out: the receiver's person has not decided (or it waits its turn there, `waitingFor: "busy"`). In: this person has not decided. */
  | "asking"
  | "active"
  | "paused"
  /** Every byte confirmed; the receiver is checking the digest. */
  | "verifying"
  | "done"
  | "failed"
  | "declined"
  | "cancelled";

export interface FileTransferRecord {
  /** The sender's id, on the wire. */
  id: string;
  direction: "in" | "out";
  file: FileInfo;
  state: TransferState;
  /** Out: bytes the receiver confirmed. In: bytes stored durably, where a restart resumes. */
  confirmed: number;
  /** SHA-256 of the file, base64url: the sender's own, or the one it announced. */
  digest?: string;
  pausedBy?: "me" | "peer";
  /** Out, `asking`: why the receiver waits. */
  waitingFor?: "consent" | "busy";
  error?: string;
  /** When the transfer began (the offer), for its time to live. */
  since: number;
  /** In: the person accepted it (not taken on its own). */
  consented?: boolean;
  /**
   * In, `cancelled`: the sender stopped it (`pf-abort`), not this person. Offered again (the sender could not read its
   * file and sends it again), it is taken again from the start.
   */
  abortedBySender?: boolean;
  /**
   * In: taken, by the person or within the app's limits. An offer that expired unanswered never was, so offered again
   * it is refused, never taken without asking. Out: the receiver took it (`pf-accept`), so the offer's week no longer
   * ends it (`sweep`): a file paused or cut off for more than a week failed "Not delivered in time" when it went on,
   * and its part there was deleted.
   */
  agreed?: boolean;
  /**
   * In: how long it went with no byte and no change of state while a session was open, as of when it was last kept
   * (`ChatFiles.idleFor`). Time with no session does not count. Absent (an older record): none so far.
   */
  idleMs?: number;
}

const FINAL: ReadonlySet<TransferState> = new Set(["done", "failed", "declined", "cancelled"]);
export const transferEnded = (record: FileTransferRecord): boolean => FINAL.has(record.state);

/**
 * Whether a file sent from here arrived whole (the receiver confirmed every byte, and may be checking it): too late
 * for its person to cancel. The receiver's check comes before a `pf-abort` behind it, so it would keep the file while
 * the sender said it was cancelled. Not once the receiver asks about it again (`asking`), nor paused here.
 */
export function sentWhole(record: FileTransferRecord): boolean {
  if (record.direction !== "out" || transferEnded(record)) return false;
  return record.state === "verifying" || (record.file.size > 0 && record.confirmed === record.file.size && record.state !== "asking" && record.state !== "paused");
}

/**
 * Whether an unfinished transfer is stuck, so its person is offered to push it: "Send again" (sending) or "Ask again"
 * (receiving). `movedAt` is when its bytes last moved, `restored` that it has not moved since the app started. What
 * waits for a person (an answer, a pause) is not stuck, and a failed one has its own "Retry".
 */
export function transferStalled(record: FileTransferRecord, movedAt: number, restored: boolean, now: number): boolean {
  if (transferEnded(record) || record.state === "asking" || record.state === "paused") return false;
  if (record.direction === "in" && record.state === "verifying") return false;
  return restored || now - movedAt >= FILE_LIMITS.stallMs;
}

/** A file being sent, read in ranges. */
export interface OutgoingSource {
  read(offset: number, length: number): Promise<Uint8Array>;
  /** SHA-256 of the whole file, base64url. */
  digest(): Promise<string>;
}

/** Where a file being received is written, in order, from `offset`. */
export interface IncomingTarget {
  /** Bytes already stored when it was opened: where this transfer resumes. */
  readonly offset: number;
  append(bytes: Uint8Array): Promise<void>;
  /** What was appended is durable. */
  flush(): Promise<void>;
  /** Checks what was stored against the sender's digest, and keeps the file when it matches. */
  verify(digest: string): Promise<boolean>;
  /** Removes what was stored. */
  discard(): Promise<void>;
}

export type OfferDecision = "accept" | "ask" | { refuse: RefuseReason; room?: number };
export type RefuseReason = "declined" | "no-room" | "too-many" | "damaged" | "cancelled" | "expired" | "invalid";

export interface ChatFilesHost {
  /** Sends a frame on the open session; false when there is none. */
  send(frame: Record<string, unknown>): boolean;
  /**
   * Sends a file's bytes at `offset` in the form the open session agreed (WISP 501 § files/4): a binary message, or
   * the `pf-data` frame; false when there is no session or it has no room. A host without it gets `pf-data` through `send`.
   */
  sendData?(id: string, offset: number, data: Uint8Array): boolean;
  /**
   * A new offer from the contact: take it, ask the person, or refuse it. `again`: a file taken here without asking
   * that ended (failed, or stopped by the sender) and is offered again; it counts against the same limits as a new one.
   */
  decide(file: FileInfo, again?: boolean): Promise<OfferDecision>;
  openTarget(record: FileTransferRecord): Promise<IncomingTarget>;
  openSource(record: FileTransferRecord): Promise<OutgoingSource>;
  /**
   * Something changed: keep it and show it. `transferred` is what moved so far (confirmed by the receiver when
   * sending, stored when receiving); `progress` says only that moved, so keeping it can wait.
   */
  changed(record: FileTransferRecord, transferred: number, progress: boolean): void;
  /**
   * Resolves once what `changed` was given so far is kept, so a restart finds it. A receiver says a file is done
   * (`pf-done`) only then: said before, a restart found it unfinished while its sender had it done, and asking for it
   * again got no answer. Absent: `changed` keeps it at once.
   */
  kept?(): Promise<void>;
  /** Bytes a file may still take here, or null when the platform does not say. */
  room?(): Promise<number | null>;
  /**
   * Resolves once the session can take another data frame without crowding out everything else on it (nothing when it
   * can now: a large file does not make a promise per frame). Channels with a
   * small send budget (native, iroh) refuse frames past it; sending into a full one again at once spun a loop of
   * promises that never let the budget drain, and froze the app.
   */
  writable?(): Promise<void> | undefined;
  /**
   * Asked before each data frame once a transfer has sent more than its file's size (`sent` is every byte of data sent
   * for it so far, parts sent again included): false ends the transfer. A host with a budget for what it sends says so here.
   */
  resend?(record: FileTransferRecord, sent: number): boolean;
  now?(): number;
  /**
   * The monotonic clock the files are paced by (`FilePace`): a chunk's round trip to its confirm. Not the wall clock: the
   * device clock set back an hour mid-upload read a round trip of 1 ms, and a 1 Gbit/s upload went at a ninth of its rate.
   * A file arriving counts its quiet time on it too (`idleFor`, `armNudge`).
   */
  elapsed?(): number;
  /**
   * Receiving, a confirm goes every `FILE_LIMITS.ackEveryBytes` stored, or `FILE_LIMITS.ackWaitMs` after the first
   * bytes it would confirm, not whenever the writes are all done (nearly every chunk). Not for a group's edges: on a
   * shared uplink an edge's window goes down to a chunk (`FileUplink.floor`), far less than a confirm's worth.
   */
  batchConfirms?: boolean;
  /**
   * The uplink this chat's files share with others that leave the device by it (`FileUplink`): a group's edges, each
   * a `ChatFiles` of its own, serving one file to several members at once. Absent: the uplink is this chat's alone.
   */
  uplink?: FileUplink;
}

/** What a `FileUplink` asks of the `ChatFiles` that share it. */
interface UplinkMember {
  /** Its files are sending: bytes in flight, or held for the window. */
  sending(): boolean;
  /** The shortest round trip its files saw on its own session. */
  baseRtt(): number;
}

/**
 * The uplink several chats' files leave the device by. Each chat paces its files by its own path (`FilePace`), down to
 * a floor of `FILE_LIMITS.minWindowBytes`; on one uplink, that floor is shared out among the chats sending at once.
 * Each with a floor of its own, a member serving a file to three members on a 1 Mbit/s uplink kept 192 KiB in flight,
 * and everything else it sent (texts, a ring, a call's voice) waited 1-2 s behind them, up to 5.8 s (agents#1569). A
 * chat whose receiver barely confirms holds only its share, never the others' bytes. Each chat also reads the queue
 * against the lowest round trip of the uplink's chats, not its own alone (`lowestBase`).
 */
export class FileUplink {
  private readonly members = new Set<UplinkMember>();

  join(member: UplinkMember): void { this.members.add(member); }
  leave(member: UplinkMember): void { this.members.delete(member); }

  /**
   * The floor of one chat's window: its share of `minWindowBytes` among the chats sending, in whole chunks, a chunk at
   * least (a window sends chunks while what is in flight is under it: 21 KiB would let two go).
   */
  floor(): number {
    let sending = 0;
    for (const member of this.members) if (member.sending()) sending++;
    const share = FILE_LIMITS.minWindowBytes / Math.max(1, sending);
    return Math.max(FILE_LIMITS.chunkBytes, Math.floor(share / FILE_LIMITS.chunkBytes) * FILE_LIMITS.chunkBytes);
  }

  /**
   * The shortest round trip any chat on the uplink saw: its path with the least queue. Each chat's own counts the
   * others' queue on the shared uplink as its path (428-637 ms read on a 1-10 ms path), and so never sees one.
   */
  lowestBase(): number {
    let lowest = Infinity;
    for (const member of this.members) lowest = Math.min(lowest, member.baseRtt());
    return lowest;
  }
}

/** How much one chat's files may have in flight on its session, sized by the path (delay-based, as LEDBAT: `paced`). */
class FilePace {
  /** Bytes the files may have in flight together: sized by the path, from the confirms (`paced`). */
  window: number = FILE_LIMITS.minWindowBytes;
  /** The shortest round trip of a chunk to its confirm: the path without a queue. */
  private baseRtt = Infinity;
  /** When a confirm last came close to `baseRtt`, or a probe measured it. */
  private baseAt = 0;
  /** The path's own round trip is being measured: one chunk in flight from `since`, until one sent then is confirmed. */
  private probe?: { since: number; window: number };
  /** A confirm has sized the window on this path. */
  private sized = false;
  /** Bytes of the chat's files confirmed on this session so far. */
  delivered = 0;
  /**
   * The round trip under way (`tried`): from `start` until a chunk sent since is confirmed, and `trialWindows` windows
   * were. `delivered` then, the round trips of its confirms added up, and whether little was in flight meanwhile
   * (`limited`: it says nothing of the window).
   */
  private round?: { start: number; delivered: number; rtts: number; squares: number; count: number; limited: boolean };
  /** The last round trip's: what the path carried, bytes per ms, its confirms' mean round trip and their spread. */
  private last = { rate: 0, rtt: 0, spread: 0 };
  /** A window a trial showed the path takes with no queue: the delay rule does not shrink the window below it. */
  private held = 0;
  /** A larger window being tried, `from` the one before: it shows in its second round trip (the first confirms what went before). */
  private trial?: { from: number; window: number; before: { rate: number; rtt: number; spread: number }; rounds: number };
  /** Round trips until the next trial, and between two trials while they are not kept (doubles with each, up to a limit). */
  private wait: number = FILE_LIMITS.trialEvery;
  private spacing: number = FILE_LIMITS.trialEvery;

  /** Another path (a session of its own opened): what was learnt of the old one goes. */
  reset(): void {
    this.window = FILE_LIMITS.minWindowBytes;
    this.baseRtt = Infinity;
    this.baseAt = 0;
    this.probe = undefined;
    this.sized = false;
    this.last = { rate: 0, rtt: 0, spread: 0 };
    this.held = 0;
    this.round = this.trial = undefined;
    this.wait = this.spacing = FILE_LIMITS.trialEvery;
  }

  /** The shortest round trip seen on this path. */
  get base(): number { return this.baseRtt; }

  /**
   * What may be in flight now: one chunk while the path's own round trip is measured, else the window; before any
   * confirm sized it, no more than `floor` (the chat's share of an uplink it shares: three edges starting at once each
   * sent their whole 64 KiB, 1.5 s of queue at 1 Mbit/s).
   */
  limit(floor: number): number { return this.probe ? FILE_LIMITS.chunkBytes : this.sized ? this.window : Math.min(this.window, floor); }

  /**
   * A confirm came for a chunk sent at `sentAt` with `flight` bytes in flight then: the window becomes what keeps the path
   * busy with no more than `FILE_LIMITS.queueMs` of queue on it, or half its round trip on a long path
   * (`FILE_LIMITS.queueOfBase`) (delay-based, as LEDBAT). Throughput is about
   * flight / rtt, so flight × (base + queueMs) / rtt: it grows while confirms come about as fast as they can, and shrinks
   * when they slow down because the files queue on a slow uplink, ahead of everything else the sender says there.
   * The base is measured again once no confirm has come close to it for `FILE_LIMITS.baseProbeMs`: with one chunk in
   * flight, so the queue drains first and a slow link's own queue never passes for a longer path. `floor`: the least
   * the window is, `minWindowBytes` or the chat's share of an uplink it shares (`FileUplink.floor`). A round trip that
   * wavers on its own reads as queue here: the window is sized by rate as well (`tried`).
   */
  paced(sentAt: number, flight: number, now: number, floor: number = FILE_LIMITS.minWindowBytes, lowest = Infinity): void {
    const rtt = Math.max(1, now - sentAt);
    this.sized = true;
    if (this.probe) {
      // Sent before the probe: it waited behind the queue the probe lets drain.
      if (sentAt < this.probe.since) return;
      this.baseRtt = rtt;
      this.baseAt = now;
      this.window = this.probe.window;
      this.probe = undefined;
      return;
    }
    if (rtt - this.baseRtt < FILE_LIMITS.queueMs / 2) this.baseAt = now;
    this.baseRtt = Math.min(this.baseRtt, rtt);
    if (now - this.baseAt > FILE_LIMITS.baseProbeMs) {
      // One chunk in flight carries nothing to compare: the round trips start again after it, and a trial waits for the
      // queue it drained to fill again (that spreads the round trips as a waver does).
      this.probe = { since: now, window: this.window };
      this.round = this.trial = undefined;
      this.wait = Math.max(this.wait, FILE_LIMITS.trialEvery);
      return;
    }
    // No queue to speak of yet: twice as much per round trip at least, as a long fast path needs many to fill. On a
    // shared uplink, the queue is read against the lowest round trip any of its chats saw.
    const base = Math.min(this.baseRtt, lowest);
    const queueMs = Math.max(FILE_LIMITS.queueMs, base * FILE_LIMITS.queueOfBase);
    const fits = Math.max((flight * (base + queueMs)) / rtt, rtt - base < queueMs / 2 ? 2 * flight : 0);
    // Little was in flight (a file starting or ending): that says nothing about a larger window being too large.
    const limited = flight < this.window / 2;
    const delayed = limited ? Math.max(this.window, fits) : fits;
    this.tried(sentAt, rtt, now, limited);
    this.window = Math.min(FILE_LIMITS.chatWindowBytes, Math.max(floor, Math.round(this.trial?.window ?? Math.max(delayed, this.held))));
  }

  /**
   * Sizes the window by rate: what the delay rule holds back may be a waver of the path, not a queue. After
   * `trialEvery` round trips a larger window is tried. On a full link the bytes it adds wait in its queue, and the
   * round trip grows by them at the rate the path carries; where the path only wavers, the round trip stays and the
   * larger window carries more. So a trial whose round trip grew by less than `trialPaid` of that queue is kept
   * (`held`) and a larger one tried at once; else what was kept goes down a step, and the next trial waits twice as
   * long. A trial adds `trialQueueMs` of queue at most, meanwhile, and goes only where the round trip wavers (`waverMs`).
   */
  private tried(sentAt: number, rtt: number, now: number, limited: boolean): void {
    const round = this.round;
    if (round) {
      round.rtts += rtt;
      round.squares += rtt * rtt;
      round.count++;
      if (limited) round.limited = true;
    }
    // A trial's first round trip only confirms what went before it: it lasts no longer than that.
    const windows = this.trial?.rounds === 0 ? 0 : FILE_LIMITS.trialWindows;
    if (round && (sentAt < round.start || this.delivered - round.delivered < windows * this.window)) return;
    this.round = { start: now, delivered: this.delivered, rtts: 0, squares: 0, count: 0, limited: false };
    if (!round) return;
    if (round.limited) { this.trial = undefined; return; }
    const trial = this.trial;
    if (trial && ++trial.rounds < 2) return;
    const mean = round.rtts / round.count;
    const last = { rate: (this.delivered - round.delivered) / Math.max(1, now - round.start), rtt: mean, spread: Math.sqrt(Math.max(0, round.squares / round.count - mean * mean)) };
    if (trial) {
      const queued = (trial.window - trial.from) / trial.before.rate;
      const paid = last.rtt - trial.before.rtt < queued * FILE_LIMITS.trialPaid;
      this.held = paid ? trial.window : Math.min(this.held, trial.from) * (trial.from / trial.window);
      this.spacing = paid ? FILE_LIMITS.trialEvery : Math.min(FILE_LIMITS.trialEvery * 8, this.spacing * 2);
      this.wait = paid ? 0 : this.spacing;
      this.trial = undefined;
    }
    this.last = last;
    if (this.wait > 0) { this.wait--; return; }
    if (last.spread < FILE_LIMITS.waverMs) return;
    // Larger than the window it was measured with. On a full link what it adds is queue at that rate, ahead of the
    // sender's texts: `trialQueueMs` of it at most, and a chunk at least (windows go by chunks), or no trial.
    const step = Math.min(this.window * (FILE_LIMITS.trialGain - 1), last.rate * FILE_LIMITS.trialQueueMs);
    const window = Math.round(this.window + step);
    if (step >= FILE_LIMITS.chunkBytes && window <= FILE_LIMITS.chatWindowBytes) this.trial = { from: this.window, window, before: last, rounds: 0 };
  }
}

interface Outgoing {
  source?: Promise<OutgoingSource>;
  next: number;
  /** Bytes of data sent for it since the app started (or since its person sent it again), parts sent again included. */
  sent: number;
  /** Bumped whenever sending stops or restarts: a read that finishes late sends nothing. */
  generation: number;
  /**
   * The generation a pump runs for. A pump still waiting on a session that went (a send that never drains) belongs to
   * an older generation, and does not keep the next session's pump from starting.
   */
  pumping?: number;
  /** The file read ahead (a MiB), while it sends: one paused or cut off holds none (32 paused held 32 MiB). */
  block?: { start: number; bytes: Uint8Array };
  timer?: ReturnType<typeof setTimeout>;
  /** A pump that paused on a refused frame starts again. */
  wake?: ReturnType<typeof setTimeout>;
  /** Chunks sent and not confirmed yet, in order: where each ended, when it went, and the chat's bytes in flight then. */
  sends: { end: number; at: number; flight: number; generation: number }[];
  /** The contact holds no offer of it: paused before it was offered, or refused as one too many and waiting its turn. */
  unoffered?: boolean;
  /** Refused as one too many asked about there: offered again once fewer of this side's files wait for an answer there. */
  waitsForAnswer?: boolean;
}

interface Incoming {
  target?: Promise<IncomingTarget>;
  /** Nothing arrived for a while: the receiver says again where it stands. */
  timer?: ReturnType<typeof setTimeout>;
  /** When data last came (the timer is not moved for every chunk). */
  heardAt?: number;
  /** What was stored and is not confirmed yet is confirmed when it fires (`FILE_LIMITS.ackWaitMs`). */
  ackTimer?: ReturnType<typeof setTimeout>;
  /** Bytes taken in order (some may still be on their way to storage). */
  written: number;
  stored: number;
  acked: number;
  checkpointed: number;
  gapAt?: number;
  writing: Promise<void>;
  verifying?: boolean;
  /** Where it is written is being opened, before it is accepted: it holds one of the turns already. */
  starting?: boolean;
  /** What was stored is being removed: nothing more is written. */
  dropped?: boolean;
  /** While a session is open: since when it went with no byte and no change of state, beyond its record's `idleMs`. */
  quietFrom?: number;
  /** The state its idle time was last counted from: another one starts the count again. */
  quietState?: TransferState;
}

interface Entry {
  record: FileTransferRecord;
  out?: Outgoing;
  in?: Incoming;
  /** Its place among the chat's files (`ChatFiles.place`): the order they came in, which goes first when turns free up. */
  order?: number;
  /** What it adds to `ChatFiles.takenEnded`, as of its last `track`. */
  takenEnded?: number;
}

/** A file received here taken without asking that is kept, or on its way: what counts against the contact's limit. */
const countsUnasked = (record: FileTransferRecord): boolean =>
  record.direction === "in" && !record.consented && record.state !== "asking" && record.state !== "failed" && record.state !== "declined" && record.state !== "cancelled";

/** A file arriving that holds one of the turns of the files arriving at once (`maxActiveIncoming`). */
const arriving = (entry: Entry): boolean =>
  entry.record.direction === "in" && (entry.record.state === "active" || entry.record.state === "verifying" || !!entry.in?.starting);

const key = (direction: "in" | "out", id: string) => `${direction}:${id}`;
const isInt = (value: unknown, max = Number.MAX_SAFE_INTEGER): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= max;

/**
 * files/4 (WISP 501 § files/4): a chunk as one binary message of the session, in place of the base64url text of a
 * `pf-data` frame, which is a third more than the bytes it carries:
 *
 *   kind 0x04 (1) | id length (1) | id (ASCII) | offset (8, big endian) | data (1 to `FILE_LIMITS.chunkBytes`)
 */
export const FILE_DATA_KIND = 0x04;
const FILE_DATA_OFFSET_BYTES = 8;

/** The binary message for the bytes of file `id` at `offset`. Throws on what no receiver would take. */
export function encodeFileData(id: string, offset: number, data: Uint8Array): Uint8Array {
  if (!ID.test(id) || !isInt(offset) || !data.length || data.length > FILE_LIMITS.chunkBytes) throw new Error("Invalid file data");
  const head = 2 + id.length;
  const out = new Uint8Array(head + FILE_DATA_OFFSET_BYTES + data.length);
  out[0] = FILE_DATA_KIND;
  out[1] = id.length;
  for (let i = 0; i < id.length; i++) out[2 + i] = id.charCodeAt(i);
  const view = new DataView(out.buffer);
  view.setUint32(head, Math.floor(offset / 2 ** 32));
  view.setUint32(head + 4, offset % 2 ** 32);
  out.set(data, head + FILE_DATA_OFFSET_BYTES);
  return out;
}

/** What a binary message from the contact says, or null when it is not a well-formed file data message. `data` is a view of `message`. */
export function decodeFileData(message: Uint8Array): { id: string; offset: number; data: Uint8Array } | null {
  if (message.length < 2 || message[0] !== FILE_DATA_KIND) return null;
  const head = 2 + message[1], body = head + FILE_DATA_OFFSET_BYTES;
  if (message.length <= body || message.length - body > FILE_LIMITS.chunkBytes) return null;
  const id = String.fromCharCode(...message.subarray(2, head));
  if (!ID.test(id)) return null;
  const view = new DataView(message.buffer, message.byteOffset, message.byteLength);
  const high = view.getUint32(head);
  // Past 2^53 - 1 an offset is no longer a whole number here.
  if (high > 0x1fffff) return null;
  return { id, offset: high * 2 ** 32 + view.getUint32(head + 4), data: message.subarray(body) };
}

/**
 * Why a received file could not be stored, as its record says it. A storage with no room left is told by the error's
 * name, `QuotaExceededError` (IndexedDB's, the OPFS worker's, the CLI's), never by its words: each storage words it
 * its own way, and Chromium's own has no message at all. The app reads that name as "no room here" (errorText.ts).
 * A Node write the disk had no room for (the CLI's file bytes pass Node's error up as it is) is told by its `code`,
 * `ENOSPC` or `EDQUOT`, and named so too: before, it was stored as Node's bare "ENOSPC: no space left on device, write".
 */
function storeFailure(error: unknown): string {
  const message = (error instanceof Error ? error.message : String(error)).trim();
  const { name, code } = (error ?? {}) as { name?: unknown; code?: unknown };
  const quota = (name === "QuotaExceededError" || code === "ENOSPC" || code === "EDQUOT") && !message.startsWith("QuotaExceededError");
  return `Could not store the file: ${quota ? `QuotaExceededError${message ? `: ${message}` : ""}` : message}`;
}

/**
 * The room this device tells a contact (`pf-room`, a `no-room` refusal): its free space rounded down to a power of two or
 * one and a half of one. The exact bytes would be the same from every profile on the device, and move with whatever it
 * stores, so a contact could tell one device from another, or watch it, by asking. Never more than the room itself.
 */
export function coarseRoom(room: number): number | null {
  if (!Number.isSafeInteger(room)) return null;
  if (room <= 0) return 0;
  let step = 2 ** Math.floor(Math.log2(room));
  while (step > room) step /= 2;
  while (step * 2 <= room) step *= 2;
  return room >= step * 1.5 ? step * 1.5 : step;
}

/**
 * What a refusal means to the sender's person. `taken`: the contact had accepted it (`agreed`), so an `expired` one did
 * not fail for want of an answer but stopped arriving there for a week (WISP 501 § Consent).
 */
export function refusalText(why: string, room?: number, taken?: boolean): { state: TransferState; error: string } {
  switch (why) {
    case "declined": return { state: "declined", error: "Declined by your contact" };
    case "cancelled": return { state: "cancelled", error: "Cancelled by your contact" };
    case "no-room": return { state: "failed", error: room !== undefined ? `Not enough space on your contact's device (${formatFileSize(room)} free)` : "Not enough space on your contact's device" };
    case "too-many": return { state: "failed", error: "Your contact has too many files waiting. Try again later." };
    case "damaged": return { state: "failed", error: "The file arrived damaged and was deleted. Send it again." };
    case "expired": return { state: "failed", error: taken ? "Not delivered in time. Send it again." : "Not accepted in time" };
    default: return { state: "failed", error: "Your contact could not take this file" };
  }
}

export class ChatFiles {
  private readonly entries = new Map<string, Entry>();
  /** Files sending that may have bytes not confirmed yet: what `inFlight` adds up (the rest are left out as it goes). */
  private readonly moving = new Set<Entry>();
  /** Files that stopped sending for the chat's window alone: they go on once another's bytes are confirmed. */
  private readonly held = new Set<Entry>();
  /**
   * The entries not ended (`track`): what is still to come or under way is read from these, not from every file the
   * chat ever had, which it keeps for good. An offer read all of them, in every chat, at 100,000 files about 10 ms each.
   */
  private readonly unended = new Set<Entry>();
  /**
   * Bytes of the files that ended here taken without asking (`takenUnasked`), kept as they end, come back, or go: each
   * offer added up every file the chat ever had.
   */
  private takenEnded = 0;
  /** The next file's place (`Entry.order`). */
  private places = 0;
  /**
   * Incoming files whose target is being opened (`startIncoming`), each by what it was opened for: one cancelled
   * meanwhile still holds its turn until that settles, and is no longer among `unended`.
   */
  private readonly opening = new Map<Incoming, Entry>();
  /**
   * Files sent from here, not ended, that the contact was offered (not `queued`): what its receiver counts among a
   * contact's unfinished files (`maxUnfinishedIncoming`). Offered all at once, 300 files lost the 41 past its limit
   * (`too-many`): the rest wait here as `queued`, and go as these end (`offerNext`).
   */
  private readonly there = new Set<Entry>();
  /** How many of `there` the contact takes on this session: its limit, or fewer once it refused one as too many. */
  private offerLimit: number = FILE_LIMITS.maxUnfinishedIncoming;
  /**
   * Files this side cancelled while no session carried the cancel (`pf-abort`), said on the next one. The session also
   * goes for a moment when a move swaps it (its capabilities are agreed again): unsaid, the receiver showed the file
   * moving, its bytes kept, until its idle nudge asked 30 s later.
   */
  private readonly unsaid = new Set<string>();
  private attached = false;
  /** What arrives is held where it stands (`holdIncoming`): its idle time does not count, as with no session. */
  private incomingHeld = false;
  private peerRoomValue: number | null = null;
  /** What the chat's files may have in flight, sized by the path. */
  private readonly pace = new FilePace();
  /**
   * What the chat's files had in flight just before the last confirm. A receiver confirms many chunks at once
   * (`ackEveryBytes`), and the chunks sent for them go with that much in flight, the window: counted one by one, the
   * first went with the window less a confirm, and read as a path carrying that little, it shrank the window and ended
   * every trial of a larger one (a fifth of the rate on a wavering path). Confirmed chunk by chunk, it is what each sends with.
   */
  private refill = 0;
  /** Sweeps while a session is open (`FILE_LIMITS.sweepEveryMs`). */
  private sweeper?: ReturnType<typeof setInterval>;

  constructor(private readonly host: ChatFilesHost) {}

  /** The floor of this chat's window: all of `minWindowBytes`, or its share of an uplink it shares (`FileUplink`). */
  private floor(): number { return this.host.uplink?.floor() ?? FILE_LIMITS.minWindowBytes; }

  /** Its files are sending: bytes in flight, or held for the window (`FileUplink`). */
  sending(): boolean { return this.attached && (this.inFlight() > 0 || this.held.size > 0); }

  /** The shortest round trip this chat's files saw on its session (`FileUplink.lowestBase`). */
  baseRtt(): number { return this.pace.base; }

  private now(): number { return this.host.now?.() ?? Date.now(); }

  private elapsed(): number { return this.host.elapsed?.() ?? performance.now(); }

  /** Records kept from before a restart. Nothing is sent until `attach`. */
  restore(records: FileTransferRecord[]): void {
    for (const record of records) {
      const entry: Entry = { record: { ...record } };
      if (record.direction === "out") entry.out = { next: record.confirmed, sent: 0, generation: 0, sends: [] };
      else entry.in = { written: record.confirmed, stored: record.confirmed, acked: record.confirmed, checkpointed: record.confirmed, writing: Promise.resolve(), quietState: record.state };
      const replaced = this.entries.get(key(record.direction, record.id));
      this.place(entry, replaced);
      if (replaced) this.track(replaced);
      this.track(entry);
    }
  }

  /**
   * Puts a file among the chat's. One that replaces another keeps its place, as in `entries`: the files waiting their
   * turn go in that order (`startNext`), read from `unended`, whose own order is when each last came back.
   */
  private place(entry: Entry, replaced?: Entry): void {
    entry.order = replaced?.order ?? this.places++;
    this.entries.set(key(entry.record.direction, entry.record.id), entry);
  }

  get live(): boolean { return this.attached; }
  /** What the contact said it can take, on this session. */
  get peerRoom(): number | null { return this.attached ? this.peerRoomValue : null; }

  records(): FileTransferRecord[] { return [...this.entries.values()].map((e) => ({ ...e.record })); }
  /** The records not ended: what a session opening or closing can change, not every file the chat ever had. */
  unendedRecords(): FileTransferRecord[] { return [...this.unended].map((e) => ({ ...e.record })); }
  /** Bytes still to come of the files taken here, not ended (one still asked about is not taken yet). */
  stillToCome(): number {
    let due = 0;
    for (const { record } of this.unended) if (record.direction === "in" && record.state !== "asking" && !transferEnded(record)) due += Math.max(0, record.file.size - record.confirmed);
    return due;
  }
  /** A transfer under way: offered, moving, or being checked. */
  underWay(): boolean {
    for (const { record } of this.unended) if (record.state === "offered" || record.state === "active" || record.state === "verifying") return true;
    return false;
  }
  /** Bytes of the files received here that were taken without asking and are kept (or on their way). */
  takenUnasked(): number {
    let taken = this.takenEnded;
    for (const { record } of this.unended) if (countsUnasked(record)) taken += record.file.size;
    return taken;
  }
  get(direction: "in" | "out", id: string): FileTransferRecord | undefined {
    const record = this.entries.get(key(direction, id))?.record;
    return record && { ...record };
  }
  /** Bytes moved so far: confirmed by the receiver (sending), stored (receiving). */
  transferred(direction: "in" | "out", id: string): number {
    const entry = this.entries.get(key(direction, id));
    return entry ? this.moved(entry) : 0;
  }
  /** Bytes of data sent for a file so far, parts sent again included: what sending it cost, whatever the receiver confirmed. */
  sent(id: string): number {
    return this.entries.get(key("out", id))?.out?.sent ?? 0;
  }
  private moved(entry: Entry): number {
    return entry.in && !transferEnded(entry.record) ? Math.max(entry.in.stored, entry.record.confirmed) : entry.record.confirmed;
  }

  private changed(entry: Entry, progress = false): void {
    // Bytes moved, or its state changed: its idle time starts again.
    if (entry.in && (progress || entry.in.quietState !== entry.record.state)) this.stirred(entry);
    this.track(entry);
    this.host.changed({ ...entry.record }, this.moved(entry), progress);
  }

  /** An incoming file's idle count starts again: from now while a session is open, from the next one otherwise. */
  private stirred(entry: Entry): void {
    const incoming = entry.in!;
    entry.record.idleMs = undefined;
    incoming.quietState = entry.record.state;
    incoming.quietFrom = this.idleCounts ? this.elapsed() : undefined;
  }

  /** Whether an incoming file's idle time counts now: while a session is open and what arrives is not held. */
  private get idleCounts(): boolean { return this.attached && !this.incomingHeld; }

  /**
   * What arrives is held where it stands, or goes on: the host answers its contact nothing (a contact blocked there), as
   * if this app were closed. Its idle time stops counting meanwhile, as with no session: a week of the contact blocked,
   * its session open, ended a file it held "The offer expired" and dropped its part, so unblocked it could not go on.
   */
  holdIncoming(held: boolean): void {
    if (this.incomingHeld === held) return;
    this.incomingHeld = held;
    const now = this.elapsed();
    for (const entry of this.unended) if (entry.in) this.foldIdle(entry, now);
  }

  /**
   * How long an incoming file went with no byte and no change of state while a session was open: what its record kept,
   * and this session's stretch. Time with no session (closed, the app gone, either side away) does not count. The
   * stretch counts on the monotonic clock (`elapsed`): a device clock set a week ahead while it waited for its next
   * byte ended it "The offer expired" and dropped its part.
   */
  private idleFor(entry: Entry, now: number): number {
    const from = entry.in!.quietFrom;
    return (entry.record.idleMs ?? 0) + (from === undefined ? 0 : Math.max(0, now - from));
  }

  /** The idle time so far goes into the record, kept with it from now on; the stretch counted here starts again. */
  private foldIdle(entry: Entry, now: number): number {
    const idle = this.idleFor(entry, now);
    entry.record.idleMs = idle || undefined;
    entry.in!.quietFrom = this.idleCounts ? now : undefined;
    return idle;
  }

  /**
   * Keeps `unended` to the entries of this chat not ended. Each change of a record's state is reported (`changed`),
   * so that is where a file that ended leaves it, and one taken or sent again comes back. A file that ended adds what
   * it counts to `takenEnded` here, and takes it back once it comes back or leaves the chat.
   */
  private track(entry: Entry): void {
    const current = this.entries.get(key(entry.record.direction, entry.record.id)) === entry;
    if (!transferEnded(entry.record) && current) this.unended.add(entry);
    else this.unended.delete(entry);
    if (entry.out && this.unended.has(entry) && entry.record.state !== "queued" && !entry.out.unoffered) this.there.add(entry);
    else this.there.delete(entry);
    const taken = current && !this.unended.has(entry) && countsUnasked(entry.record) ? entry.record.file.size : 0;
    this.takenEnded += taken - (entry.takenEnded ?? 0);
    entry.takenEnded = taken;
  }

  private send(frame: Record<string, unknown>): boolean {
    return this.attached && this.host.send(frame);
  }

  private sendData(id: string, offset: number, data: Uint8Array): boolean {
    if (!this.host.sendData) return this.send({ t: "pf-data", id, offset, data: toBase64Url(data) });
    return this.attached && this.host.sendData(id, offset, data);
  }

  /** A session that agreed files/3 is open: say what fits here, then offer again what is not finished. */
  attach(): void {
    this.attached = true;
    this.peerRoomValue = null;
    // Another session may be another path.
    this.pace.reset();
    this.refill = 0;
    this.offerLimit = FILE_LIMITS.maxUnfinishedIncoming;
    this.host.uplink?.join(this);
    void this.sayRoom();
    for (const id of this.unsaid) if (this.send({ t: "pf-abort", id })) this.unsaid.delete(id);
    // The idle time of what arrives counts again from now: none while no session was open (WISP 501 § Consent).
    const now = this.elapsed();
    for (const entry of this.unended) if (entry.in) { entry.record.idleMs = this.idleFor(entry, now) || undefined; entry.in.quietFrom = this.idleCounts ? now : undefined; entry.in.quietState = entry.record.state; }
    clearInterval(this.sweeper);
    this.sweeper = setInterval(() => this.sweep(), FILE_LIMITS.sweepEveryMs);
    // A headless app (the CLI) is not kept running for it.
    (this.sweeper as { unref?: () => void }).unref?.();
    this.sweep();
    // Only the files not ended: walking every one the chat kept cost each switch of path 8 ms at 100,000 files.
    for (const entry of [...this.unended]) {
      if (transferEnded(entry.record)) continue;
      // Paused here before the contact was offered it: it is offered once resumed.
      if (entry.record.direction === "out") { if (entry.record.state === "queued") this.offerIfRoom(entry); else if (!entry.out!.unoffered) this.announce(entry); }
      else if (entry.record.state === "queued") this.startIncoming(entry);
      // The sender offers again on its own; one that does not (an older app, one stuck) is asked.
      else if (entry.record.state === "active") this.armNudge(entry);
      // Paused there: a sender that cancelled it meanwhile no longer offers it, and asked, ends it (`pf-abort`). One
      // that still has it paused answers with its paused offer, and nothing moves.
      else if (entry.record.state === "paused" && entry.record.pausedBy === "peer") this.send({ t: "pf-accept", id: entry.record.id, offset: entry.in!.written });
      // Still asked about here: a sender that cancelled, deleted or let it expire meanwhile no longer offers it, and asked,
      // ends it (`pf-abort`), so Accept is not shown for a file that will never come. One that still offers it waits.
      else if (entry.record.state === "asking") this.send({ t: "pf-wait", id: entry.record.id, why: "consent" });
    }
  }

  /** The session went: nothing moves until the next one. What was received is made durable. */
  detach(): void {
    if (!this.attached) return;
    this.attached = false;
    this.peerRoomValue = null;
    this.moving.clear(); this.held.clear();
    this.host.uplink?.leave(this);
    clearInterval(this.sweeper);
    this.sweeper = undefined;
    const now = this.elapsed();
    // One that ended has no timer left and nothing in flight (`end`).
    for (const entry of [...this.unended]) {
      if (entry.out) { entry.out.generation++; clearTimeout(entry.out.timer); clearTimeout(entry.out.wake); entry.out.next = entry.record.confirmed; entry.out.block = undefined; }
      if (entry.in) { clearTimeout(entry.in.timer); clearTimeout(entry.in.ackTimer); entry.in.ackTimer = undefined; }
      if (entry.in && !transferEnded(entry.record)) {
        // Its idle time stops counting until the next session, and what it came to is kept (a stall, not a moving file).
        if (entry.in.quietFrom !== undefined && this.foldIdle(entry, now) >= FILE_LIMITS.stallMs && entry.record.state === "active") this.changed(entry);
        void this.checkpoint(entry);
      }
    }
  }

  /** The app stops: no more sweeps. */
  stop(): void {
    clearInterval(this.sweeper);
    this.sweeper = undefined;
  }

  /**
   * Offers ended by their time to live. The host calls it now and then; `attach` does too, and it runs every
   * `FILE_LIMITS.sweepEveryMs` while a session is open. A file taken here and waiting its turn ends too once nothing of
   * it arrived in that time: its sender never sent it. Offered again, it is taken again (`retakeAgreed`). So does one
   * arriving (`active`) that had no byte and no change of state for that long while a session was open (`idleFor`):
   * paused there or here, or with no session, it waits as long as it takes (WISP 501 § Consent).
   */
  sweep(): void {
    const now = this.now(), elapsed = this.elapsed();
    let freed = false;
    // Only the files not ended: walking every one the chat kept cost each session opened 5 ms at 100,000 files.
    for (const entry of [...this.unended]) {
      const { record } = entry;
      if (record.direction === "in" && record.state === "active") {
        const incoming = entry.in!;
        // Ended only while a session carries it there (`pf-refuse`); its idle time counts only then anyway.
        if (!this.attached || incoming.verifying || incoming.starting) continue;
        if (this.idleFor(entry, elapsed) < FILE_LIMITS.offerTtlMs) {
          // A stall so far is kept with its record, so a restart (the app closed with no goodbye) loses at most a sweep's worth.
          if (incoming.quietFrom !== undefined && elapsed - incoming.quietFrom >= FILE_LIMITS.stallMs) { this.foldIdle(entry, elapsed); this.changed(entry); }
          continue;
        }
        void this.discardStored(entry);
        this.end(entry, "failed", "The offer expired");
        this.send({ t: "pf-refuse", id: record.id, why: "expired" });
        freed = true;
        continue;
      }
      if (!["queued", "offered", "asking"].includes(record.state) || record.since + FILE_LIMITS.offerTtlMs > now) continue;
      // Taken there: what it waits for now is the receiver's to end (its own week to arrive, `pf-refuse`).
      if (record.direction === "out" && record.agreed) continue;
      if (record.direction === "in" && record.state === "queued" && (entry.in?.starting || this.moved(entry) > 0)) continue;
      this.end(entry, "failed", record.direction === "in" ? "The offer expired" : record.state === "queued" ? "Not delivered in time" : "Not accepted in time");
      // Ended here, it ends there too: the receiver's week began when the offer arrived, later, and it still showed Accept.
      this.send(record.direction === "in" ? { t: "pf-refuse", id: record.id, why: "expired" } : { t: "pf-abort", id: record.id });
    }
    // A file that ended arriving gives its turn to the next one waiting.
    if (freed) this.startNext();
  }

  /**
   * Whether the sender's `pf-abort` for an offer still asked about here is its week running out there (`sweep`), not
   * its person's Cancel: the frame says neither. Never answered here, it was never taken there either, so a Cancel
   * comes before the sweep that ends it a week after the sender offered it (`offer`, `retry`), which was before it
   * arrived here (`since`, this side's own clock; not the file's time, which may be days older). From
   * `offerLatencyMs` before this side's own week ends, an abort reads as that end: a Cancel only there, when this
   * side's sweep would end it as expired within the hour anyway. One that arrived late (offered while this side was
   * away) began its week there earlier, so its end reads as a Cancel, as before. Only a reason in `pf-abort` could tell
   * those apart. `since` is the wall clock, kept across restarts: set forward, it ends the week early here as `sweep` does.
   */
  private ranOutThere(record: FileTransferRecord): boolean {
    if (record.direction !== "in" || record.state !== "asking") return false;
    return this.now() >= record.since + FILE_LIMITS.offerTtlMs - FILE_LIMITS.offerLatencyMs;
  }

  private async sayRoom(): Promise<void> {
    const room = await this.host.room?.().catch(() => null);
    const max = typeof room === "number" ? coarseRoom(room) : null;
    if (max !== null) this.send({ t: "pf-room", max });
  }

  private refuseOffer(id: string, decision: { refuse: RefuseReason; room?: number }): void {
    const room = decision.room !== undefined ? coarseRoom(decision.room) : null;
    this.send({ t: "pf-refuse", id, why: decision.refuse, ...(room !== null && { room }) });
  }

  // ─── Sending ────────────────────────────────────────────────────────────

  /** A new file to send: offered now if a session is open, or on the next one. */
  offer(file: FileInfo, digest?: string): FileTransferRecord {
    if (!ID.test(file.id) || !isInt(file.size)) throw new Error("Invalid file");
    if (this.entries.has(key("out", file.id))) throw new Error("File transfer already active");
    const entry: Entry = {
      record: { id: file.id, direction: "out", file, state: "queued", confirmed: 0, since: this.now(), ...(digest && { digest }) },
      out: { next: 0, sent: 0, generation: 0, sends: [] },
    };
    this.place(entry);
    this.changed(entry);
    this.offerIfRoom(entry);
    return { ...entry.record };
  }

  /** A file the contact was not offered yet goes now if it has room for one more of this side's (`there`); else it waits as `queued`. */
  private offerIfRoom(entry: Entry): void {
    if (this.attached && this.there.size < this.offerLimit) this.announce(entry);
  }

  /**
   * One of this side's files there ended, or was answered: the ones waiting for room go, in the order they were sent.
   * One refused as one too many asked about goes only once fewer of this side's wait for an answer there.
   */
  private offerNext(): void {
    if (!this.attached) return;
    let answers = FILE_LIMITS.maxWaitingOffers - this.askingThere();
    for (const entry of this.unended) {
      if (this.there.size >= this.offerLimit) return;
      if (!entry.out || entry.record.state !== "queued") continue;
      if (entry.out.waitsForAnswer) { if (answers <= 0) continue; answers--; }
      this.announce(entry);
    }
  }

  /** This side's files there that wait for the person there to answer: the receiver takes `maxWaitingOffers` of them. */
  private askingThere(except?: Entry): number {
    let count = 0;
    for (const entry of this.there) if (entry !== except && entry.record.state === "asking" && entry.record.waitingFor === "consent") count++;
    return count;
  }

  /**
   * Refused as one too many there: it waits as `queued`, offered again once another of this side's files there ends.
   * With `maxWaitingOffers` of them asked about there, it is that limit (a file to be asked about): it goes once one of
   * those is answered, and the files taken without asking still go. Else it is the contact's unfinished files: no more
   * than the others there are offered on this session. With none of them there, nothing would end: false, it fails.
   */
  private waitForRoom(entry: Entry): boolean {
    const { record } = entry, out = entry.out!;
    const others = this.there.size - (this.there.has(entry) ? 1 : 0);
    if (!others) return false;
    // Narrowed for it, a photo after a video nobody answered waited for that answer, a week at most.
    if (this.askingThere(entry) >= FILE_LIMITS.maxWaitingOffers) out.waitsForAnswer = true;
    else this.offerLimit = Math.min(this.offerLimit, others);
    out.unoffered = true;
    out.generation++; out.next = record.confirmed; out.block = undefined; clearTimeout(out.timer);
    this.moving.delete(entry); this.held.delete(entry);
    // Its sender's pause holds: resumed, it is offered again.
    if (record.state !== "paused" || record.pausedBy !== "me") { record.state = "queued"; record.pausedBy = record.waitingFor = undefined; }
    // Nothing is agreed there any more: unoffered, its week ends it (`sweep`).
    record.agreed = undefined;
    this.changed(entry);
    this.wakeHeld();
    return true;
  }

  private offerFrame(record: FileTransferRecord, paused: boolean): Record<string, unknown> {
    const { file } = record;
    return { t: "pf-offer", id: file.id, name: file.name, mime: file.mime, size: file.size, ts: file.timestamp, ...(file.voice && { voice: file.voice }), ...(file.video && { video: file.video }), ...(file.image && { image: file.image }), ...(file.reply && { r: wireReply(file.reply) }), ...(readForwarded(file.forwarded) && { fw: file.forwarded }), ...(isChatAppId(file.app) && { app: file.app }), ...(paused && { paused: true }) };
  }

  private announce(entry: Entry): void {
    const { record } = entry, out = entry.out!;
    out.generation++;
    out.next = record.confirmed;
    const paused = record.state === "paused" && record.pausedBy === "me";
    if (!this.send(this.offerFrame(record, paused))) return;
    if (out.unoffered || out.waitsForAnswer) { out.unoffered = out.waitsForAnswer = undefined; this.track(entry); }
    // Every byte was confirmed: it stays so (`sentWhole`), the receiver answers with its check (`pf-done`) or its offset.
    // As `offered`, an empty file was one nobody had answered yet, and its Cancel left it cancelled here, kept there.
    if (!paused && record.state !== "offered" && record.state !== "verifying") { record.state = "offered"; record.pausedBy = undefined; this.changed(entry); }
    this.armStall(entry);
  }

  private armStall(entry: Entry): void {
    const out = entry.out!;
    clearTimeout(out.timer);
    if (!this.attached || transferEnded(entry.record) || entry.record.state === "paused" || entry.record.state === "asking") return;
    out.timer = setTimeout(() => {
      // Nothing came back: what is on its way was lost (a switch, a drop not seen yet). Offering again resyncs.
      if (this.attached && !transferEnded(entry.record) && entry.record.state !== "paused" && entry.record.state !== "asking") this.announce(entry);
    }, FILE_LIMITS.idleMs);
  }

  private source(entry: Entry): Promise<OutgoingSource> {
    const out = entry.out!;
    out.source ??= this.host.openSource(entry.record);
    out.source.catch(() => { out.source = undefined; });
    return out.source;
  }

  private async chunkAt(entry: Entry, offset: number, generation: number): Promise<Uint8Array> {
    const out = entry.out!, size = entry.record.file.size;
    const length = Math.min(FILE_LIMITS.chunkBytes, size - offset);
    let block = out.block;
    if (!block || offset < block.start || offset + length > block.start + block.bytes.length) {
      const bytes = await (await this.source(entry)).read(offset, Math.min(FILE_LIMITS.readBytes, size - offset));
      if (!bytes.length) throw new Error("The file is shorter than it says");
      block = { start: offset, bytes };
      // Kept only while it still sends: a read that ends after a pause would hold its MiB until the file ended.
      if (generation === out.generation) out.block = block;
    }
    const at = offset - block.start;
    return block.bytes.subarray(at, at + length);
  }

  /** Whether this file's own window lets it send more. */
  private fileMayPump(entry: Entry): boolean {
    const { record } = entry, out = entry.out!;
    return this.attached && record.state === "active" && out.next < record.file.size && out.next - record.confirmed < FILE_LIMITS.windowBytes;
  }

  private shouldPump(entry: Entry): boolean {
    return this.fileMayPump(entry) && this.inFlight() < this.pace.limit(this.floor());
  }

  /** Bytes this chat's files sent and have not seen confirmed. */
  private inFlight(): number {
    let bytes = 0;
    for (const entry of this.moving) {
      const out = entry.out, { record } = entry;
      if (!out || record.state !== "active" || out.next <= record.confirmed) { this.moving.delete(entry); continue; }
      bytes += out.next - record.confirmed;
    }
    return bytes;
  }

  /** Bytes were confirmed, or a file stopped sending: the files the chat's window held go on, before the one that freed it. */
  private wakeHeld(): void {
    for (const entry of [...this.held]) { this.held.delete(entry); void this.pump(entry); }
  }

  /**
   * Whether the next `length` bytes go. Within the file's size they always do; past it the receiver is having parts
   * sent again, which nothing it says bounds, so this side does.
   */
  private mayResend(entry: Entry, length: number): boolean {
    const { record } = entry, size = record.file.size, sent = entry.out!.sent + length;
    if (sent <= size) return true;
    return sent - size <= 2 * size + FILE_LIMITS.resendBytes && this.host.resend?.({ ...record }, sent) !== false;
  }

  private async pump(entry: Entry): Promise<void> {
    const out = entry.out!;
    if (out.pumping === out.generation) return;
    const generation = out.pumping = out.generation;
    clearTimeout(out.wake);
    let refused = false;
    try {
      while (this.shouldPump(entry) && generation === out.generation) {
        const offset = out.next;
        const chunk = await this.chunkAt(entry, offset, generation);
        const room = this.host.writable?.();
        if (room) await room;
        if (generation !== out.generation || !this.shouldPump(entry) || out.next !== offset) break;
        if (!this.mayResend(entry, chunk.length)) {
          this.send({ t: "pf-abort", id: entry.record.id });
          this.end(entry, "failed", "Your contact asked for the same part of this file too many times");
          break;
        }
        if (!this.sendData(entry.record.id, offset, chunk)) { refused = true; break; }
        out.next = offset + chunk.length;
        out.sent += chunk.length;
        this.moving.add(entry);
        if (out.sends[out.sends.length - 1]?.generation !== generation) out.sends.length = 0;
        out.sends.push({ end: out.next, at: this.elapsed(), flight: Math.max(this.inFlight(), Math.min(this.refill, this.pace.limit(this.floor()))), generation });
      }
    } catch (error) {
      if (generation === out.generation) {
        this.send({ t: "pf-abort", id: entry.record.id });
        this.end(entry, "failed", `Could not read the file: ${error instanceof Error ? error.message : String(error)}`);
      }
    } finally {
      if (out.pumping === generation) out.pumping = undefined;
      if (generation === out.generation && this.shouldPump(entry)) {
        // A refused frame is tried again later, never at once: at once, nothing else would run until it went.
        if (refused) out.wake = setTimeout(() => void this.pump(entry), FILE_LIMITS.sendRetryMs);
        else void this.pump(entry);
      } else if (generation === out.generation && this.fileMayPump(entry)) this.held.add(entry);
    }
  }

  private async sendSum(entry: Entry): Promise<void> {
    const { record } = entry;
    if (record.state !== "verifying") { record.state = "verifying"; this.changed(entry); }
    try {
      record.digest ??= await (await this.source(entry)).digest();
    } catch (error) {
      this.send({ t: "pf-abort", id: record.id });
      this.end(entry, "failed", `Could not read the file: ${error instanceof Error ? error.message : String(error)}`);
      return;
    }
    if (record.state !== "verifying") return;
    this.send({ t: "pf-sum", id: record.id, size: record.file.size, digest: record.digest });
    this.armStall(entry);
  }

  // ─── Receiving ──────────────────────────────────────────────────────────

  // Read from the files not ended (`unended`): an offer, and each file that ended arriving, read every file the chat
  // ever had, at 100,000 files about 10 ms an offer.
  private waitingOffers(): number {
    let count = 0;
    for (const { record } of this.unended) if (record.direction === "in" && record.state === "asking") count++;
    return count;
  }

  private unfinishedIncoming(): number {
    let count = 0;
    for (const { record } of this.unended) if (record.direction === "in" && !transferEnded(record)) count++;
    return count;
  }

  private activeIncoming(except: Entry): number {
    let count = 0;
    for (const entry of this.unended) if (entry !== except && arriving(entry)) count++;
    // One that ended while its target opened holds its turn until that settles (`startIncoming`).
    for (const [incoming, entry] of this.opening) {
      // Taken again from the start, or gone from the chat: it never counts again.
      if (entry.in !== incoming || this.entries.get(key("in", entry.record.id)) !== entry) { this.opening.delete(incoming); continue; }
      if (entry !== except && incoming.starting && !this.unended.has(entry)) count++;
    }
    return count;
  }

  /**
   * Removes what this side stored of an incoming file that ends here. Through its target, opened now if need be: after
   * a restart a transfer has none until bytes arrive again, and one cancelled before that kept its part on the disk.
   * After the write under way, and with the ones queued behind it stopped: a write landing after the removal would
   * store a part of the file again.
   */
  private discardStored(entry: Entry): Promise<void> {
    const incoming = entry.in;
    if (!incoming) return Promise.resolve();
    incoming.dropped = true;
    return incoming.writing.then(() => this.target(entry)).then((t) => t.discard()).catch(() => {});
  }

  private target(entry: Entry): Promise<IncomingTarget> {
    const incoming = entry.in!;
    if (!incoming.target) {
      incoming.target = this.host.openTarget(entry.record).then((target) => {
        incoming.written = incoming.stored = incoming.acked = incoming.checkpointed = target.offset;
        return target;
      });
      incoming.target.catch(() => { incoming.target = undefined; });
    }
    return incoming.target;
  }

  /**
   * An accepted file goes when a session is open and fewer than three others arrive at once. One whose target is still
   * being opened counts among the three: counted only once active, every file offered or queued meanwhile went too, and
   * the windows of ten files and more at once overflowed the session's receive queue.
   */
  private startIncoming(entry: Entry): void {
    if (!this.attached || transferEnded(entry.record) || entry.record.state === "asking" || (entry.record.state === "paused" && entry.record.pausedBy === "me")) return;
    const incoming = entry.in!;
    if (incoming.starting) return;
    if (this.activeIncoming(entry) >= FILE_LIMITS.maxActiveIncoming) {
      if (entry.record.state !== "queued") { entry.record.state = "queued"; this.changed(entry); }
      this.send({ t: "pf-wait", id: entry.record.id, why: "busy" });
      return;
    }
    incoming.starting = true;
    this.opening.set(incoming, entry);
    void this.target(entry).then(() => {
      incoming.starting = false;
      this.opening.delete(incoming);
      // Ended, paused (here or by its sender) or cut off while it opened: its turn goes to the next one.
      if (transferEnded(entry.record) || !this.attached || entry.record.state === "paused") { this.startNext(); return; }
      entry.record.state = "active";
      entry.record.pausedBy = undefined;
      entry.in!.gapAt = undefined;
      this.changed(entry);
      this.send({ t: "pf-accept", id: entry.record.id, offset: entry.in!.written });
      entry.in!.heardAt = this.elapsed();
      this.armNudge(entry);
    }, (error) => {
      incoming.starting = false;
      this.opening.delete(incoming);
      this.end(entry, "failed", storeFailure(error));
      this.send({ t: "pf-refuse", id: entry.record.id, why: "no-room" });
      this.startNext();
    });
  }

  /**
   * The next file waiting its turn, once one ends. The others were told they wait when they were queued: told again at
   * each end, n files at once made about n²/2 frames, and their sender stored its record for each.
   */
  private startNext(): void {
    // Not attached, none starts (`startIncoming`).
    if (!this.attached) return;
    // In the order the files came in (`place`), as before when it read every file the chat had.
    const waiting: Entry[] = [];
    for (const entry of this.unended) if (entry.record.direction === "in" && entry.record.state === "queued" && !entry.in!.starting) waiting.push(entry);
    if (waiting.length > 1) waiting.sort((a, b) => a.order! - b.order!);
    for (const entry of waiting) {
      if (entry.record.direction !== "in" || entry.record.state !== "queued" || entry.in!.starting) continue;
      if (this.activeIncoming(entry) >= FILE_LIMITS.maxActiveIncoming) return;
      this.startIncoming(entry);
    }
  }

  private async onOffer(frame: Record<string, unknown>): Promise<void> {
    const id = frame.id as string;
    if (typeof frame.name !== "string" || frame.name.length > 1000 || typeof frame.mime !== "string" || frame.mime.length > 130 ||
      !isInt(frame.size) || !isInt(frame.ts) || frame.ts === 0) { this.send({ t: "pf-refuse", id, why: "invalid" }); return; }
    const file: FileInfo = { id, name: sanitizeFileName(frame.name), mime: sanitizeMime(frame.mime), size: frame.size, timestamp: frame.ts };
    const voice = parseVoiceMeta(frame.voice, file.mime);
    if (voice) file.voice = voice;
    const video = parseVideoMeta(frame.video, file.mime);
    if (video) file.video = video;
    const image = parseImageMeta(frame.image, file.mime);
    if (image) file.image = image;
    const reply = readReply(frame.r, pairedReplyAuthor);
    if (reply) file.reply = reply;
    const forwarded = readForwarded(frame.fw);
    if (forwarded) file.forwarded = forwarded;
    // Sent ahead by a mini-app: kept with the file, which is still taken as any file; a malformed one is dropped.
    if (isChatAppId(frame.app)) file.app = frame.app;
    const paused = frame.paused === true;
    const existing = this.entries.get(key("in", id));
    if (existing) {
      const { record } = existing;
      if (record.file.size !== file.size || record.file.name !== file.name) { this.send({ t: "pf-refuse", id, why: "invalid" }); return; }
      switch (record.state) {
        case "done": this.sayDone(id); return;
        case "declined": this.send({ t: "pf-refuse", id, why: "declined" }); return;
        case "cancelled":
          // Cancelled here stays cancelled; stopped by the sender (it could not read its file), it is taken again.
          if (!record.abortedBySender || (!record.agreed && !record.consented)) { this.send({ t: "pf-refuse", id, why: "cancelled" }); return; }
          if (!(await this.retakeAgreed(existing))) return;
          break;
        case "failed":
          // Expired here before anyone answered: nothing was agreed, and offered again it would skip the question.
          if (!record.agreed && !record.consented) { this.send({ t: "pf-refuse", id, why: "expired" }); return; }
          // Sent again after it failed here (damaged, not stored): taken again from the start, as it was agreed.
          if (!(await this.retakeAgreed(existing))) return;
          break;
        case "asking": this.send({ t: "pf-wait", id, why: "consent" }); return;
        // Being checked (a new session's offer, while the old one's still waits on it): the check answers, `pf-done` or
        // `pf-refuse`. Taken up again, it read as arriving at 100% for the rest of the check, with Pause and Ask again.
        // One that was being checked when the app stopped is taken up again: its check starts over.
        case "verifying": if (existing.in?.verifying) return; break;
      }
      if (record.state === "paused" && record.pausedBy === "me") { this.send({ t: "pf-wait", id, why: "paused" }); return; }
      if (paused) {
        // Paused there while it arrived, it gives its turn here to the next one waiting, as a pause here does (`pause`).
        if (record.state !== "paused") { record.state = "paused"; record.pausedBy = "peer"; this.changed(existing); void this.checkpoint(existing); this.startNext(); }
        return;
      }
      if (record.state === "paused") { record.state = "queued"; record.pausedBy = undefined; this.changed(existing); }
      this.startIncoming(existing);
      return;
    }
    // The offers waiting for an answer count only against another one asked about: a file taken without asking (a photo
    // after a few videos nobody answered yet) was refused as one too many waiting. One this large is always asked about.
    const asksTooMany = () => this.waitingOffers() >= FILE_LIMITS.maxWaitingOffers;
    if (this.unfinishedIncoming() >= FILE_LIMITS.maxUnfinishedIncoming || (file.size > FILE_LIMITS.askAboveBytes && asksTooMany())) {
      this.send({ t: "pf-refuse", id, why: "too-many" }); return;
    }
    let decision: OfferDecision;
    try { decision = await this.host.decide(file); } catch { decision = { refuse: "invalid" }; }
    if (this.entries.has(key("in", id))) return;
    if (typeof decision === "object") { this.refuseOffer(id, decision); return; }
    if (decision === "ask" && asksTooMany()) { this.send({ t: "pf-refuse", id, why: "too-many" }); return; }
    const entry: Entry = {
      record: { id, direction: "in", file, state: decision === "ask" ? "asking" : paused ? "paused" : "queued", confirmed: 0, since: this.now(),
        ...(decision !== "ask" && { agreed: true }), ...(paused && decision !== "ask" && { pausedBy: "peer" as const }) },
      in: { written: 0, stored: 0, acked: 0, checkpointed: 0, writing: Promise.resolve() },
    };
    this.place(entry);
    this.changed(entry);
    if (decision === "ask") this.send({ t: "pf-wait", id, why: "consent" });
    else if (!paused) this.startIncoming(entry);
  }

  /**
   * An agreed file that ended here, offered again. One the person consented to is taken again from the start; one taken
   * without asking is decided again, as a new offer would be (the contact's limit for files taken without asking, and
   * the room here): taken again, asked about, or refused. True when it is taken again.
   */
  private async retakeAgreed(entry: Entry): Promise<boolean> {
    const { record } = entry;
    if (this.unfinishedIncoming() >= FILE_LIMITS.maxUnfinishedIncoming) { this.send({ t: "pf-refuse", id: record.id, why: "too-many" }); return false; }
    if (!record.consented) {
      let decision: OfferDecision;
      try { decision = await this.host.decide(record.file, true); } catch { decision = { refuse: "invalid" }; }
      if (typeof decision === "object") { this.refuseOffer(record.id, decision); return false; }
      if (decision === "ask") {
        if (this.waitingOffers() >= FILE_LIMITS.maxWaitingOffers) { this.send({ t: "pf-refuse", id: record.id, why: "too-many" }); return false; }
        await this.retake(entry);
        record.state = "asking";
        record.agreed = undefined;
        this.changed(entry);
        this.send({ t: "pf-wait", id: record.id, why: "consent" });
        return false;
      }
    }
    await this.retake(entry);
    return true;
  }

  /** An agreed file that ended here, offered again: taken again from the start. */
  private async retake(entry: Entry): Promise<void> {
    await entry.in?.target?.then((t) => t.discard()).catch(() => {});
    clearTimeout(entry.in?.ackTimer);
    entry.in = { written: 0, stored: 0, acked: 0, checkpointed: 0, writing: Promise.resolve() };
    Object.assign(entry.record, { state: "queued", confirmed: 0, error: undefined, digest: undefined, abortedBySender: undefined, since: this.now() });
    this.changed(entry);
  }

  private onData(entry: Entry, frame: Record<string, unknown>): void {
    const { record } = entry, incoming = entry.in!;
    if (record.state !== "active" || !incoming.target) return;
    incoming.heardAt = this.elapsed();
    const { offset, data } = frame;
    // The bytes themselves when they came as a binary message (files/4), base64url text in a `pf-data` frame.
    const binary = data instanceof Uint8Array;
    if (!isInt(offset) || !(binary || typeof data === "string") || !data.length) return;
    if (!binary && (data.length > Math.ceil(FILE_LIMITS.chunkBytes * 4 / 3) || !DATA.test(data))) return;
    if (offset < incoming.written) {
      // Sent again (a resync): already taken. Said again only once everything is stored.
      if (incoming.stored === incoming.written) this.send({ t: "pf-got", id: record.id, offset: incoming.stored });
      return;
    }
    if (offset > incoming.written) {
      // Something before this was lost: once per gap, the sender is told where to go on from.
      if (incoming.gapAt !== incoming.written) { incoming.gapAt = incoming.written; this.send({ t: "pf-accept", id: record.id, offset: incoming.written }); }
      return;
    }
    const bytes = binary ? data : fromBase64Url(data);
    if (!bytes.length || bytes.length > FILE_LIMITS.chunkBytes || offset + bytes.length > record.file.size) return;
    // A sender never has more than its window unconfirmed, so no more waits to be written: past it, the bytes are not
    // held but asked for again (the gap above) once the storage caught up.
    if (incoming.written - incoming.stored >= FILE_LIMITS.chatWindowBytes) return;
    incoming.written += bytes.length;
    const target = incoming.target;
    incoming.writing = incoming.writing.then(async () => {
      if (transferEnded(record) || incoming.dropped) return;
      await (await target).append(bytes);
      incoming.stored = offset + bytes.length;
      const due = incoming.stored - incoming.acked >= FILE_LIMITS.ackEveryBytes || incoming.stored === record.file.size;
      if (due || (!this.host.batchConfirms && incoming.stored === incoming.written)) this.confirm(entry);
      else if (this.host.batchConfirms) incoming.ackTimer ??= setTimeout(() => this.confirm(entry), FILE_LIMITS.ackWaitMs);
      // Inside the chain of writes: waiting for the chain here would wait for itself.
      if (incoming.stored - incoming.checkpointed >= FILE_LIMITS.checkpointBytes) await this.checkpointNow(entry);
    }).catch((error) => {
      if (transferEnded(record)) return;
      this.end(entry, "failed", storeFailure(error));
      void target.then((t) => t.discard()).catch(() => {});
      this.send({ t: "pf-refuse", id: record.id, why: "no-room" });
      this.startNext();
    });
  }

  /** `pf-got` for what is stored and not confirmed yet. */
  private confirm(entry: Entry): void {
    const { record } = entry, incoming = entry.in!;
    clearTimeout(incoming.ackTimer);
    incoming.ackTimer = undefined;
    if (transferEnded(record) || incoming.stored <= incoming.acked) return;
    incoming.acked = incoming.stored;
    this.send({ t: "pf-got", id: record.id, offset: incoming.stored });
    this.changed(entry, true);
  }

  /** What was stored is durable, and a restart resumes from there. */
  private async checkpoint(entry: Entry): Promise<void> {
    if (!entry.in?.target) return;
    await entry.in.writing;
    await this.checkpointNow(entry);
  }

  private async checkpointNow(entry: Entry): Promise<void> {
    const incoming = entry.in!;
    if (!incoming.target) return;
    const stored = incoming.stored;
    if (stored === incoming.checkpointed && entry.record.confirmed === stored) return;
    try { await (await incoming.target).flush(); } catch { return; }
    incoming.checkpointed = Math.max(incoming.checkpointed, stored);
    // Kept at once (not as progress): a restart resumes from here.
    if (!transferEnded(entry.record)) { entry.record.confirmed = incoming.checkpointed; this.changed(entry); }
  }

  /** Nothing arrives for a file under way: after a quiet spell the receiver says again where it stands. */
  private armNudge(entry: Entry, delay: number = FILE_LIMITS.idleMs): void {
    const incoming = entry.in!;
    clearTimeout(incoming.timer);
    if (!this.attached || entry.record.state !== "active") return;
    incoming.heardAt ??= this.elapsed();
    incoming.timer = setTimeout(() => {
      const quiet = this.elapsed() - (incoming.heardAt ?? 0);
      if (quiet < FILE_LIMITS.idleMs) this.armNudge(entry, FILE_LIMITS.idleMs - quiet);
      else void this.askAgain(entry);
    }, delay);
  }

  /** `pf-accept` from what is taken here: the sender goes on from there (it ignores it for a transfer that ended). */
  private async askAgain(entry: Entry): Promise<void> {
    const { record } = entry, incoming = entry.in!;
    // Kept from before a restart, not opened yet: opening it says where it stands.
    if (!incoming.target) { this.startIncoming(entry); return; }
    await incoming.writing;
    if (!this.attached || record.state !== "active" || incoming.verifying) return;
    incoming.gapAt = undefined;
    this.send({ t: "pf-accept", id: record.id, offset: incoming.written });
    incoming.heardAt = this.elapsed();
    this.armNudge(entry);
  }

  private async onSum(entry: Entry, frame: Record<string, unknown>): Promise<void> {
    const { record } = entry, incoming = entry.in!;
    if (record.state === "done") { this.sayDone(record.id); return; }
    if (record.state !== "active" || incoming.verifying || !incoming.target) return;
    if (frame.size !== record.file.size || typeof frame.digest !== "string" || !DIGEST.test(frame.digest)) return;
    const digest = frame.digest;
    // Set before the writes are waited for: the check runs beside the session's frames (`handle`), and a second `pf-sum`
    // meanwhile is not a second check.
    incoming.verifying = true;
    await incoming.writing;
    // Taken again meanwhile (the sender stopped it, then offered it again): this check is the old transfer's.
    if (entry.in !== incoming) return;
    if (transferEnded(record) || record.state !== "active" || incoming.stored < record.file.size) {
      incoming.verifying = false;
      if (!transferEnded(record) && record.state === "active") this.send({ t: "pf-accept", id: record.id, offset: incoming.stored });
      return;
    }
    record.state = "verifying";
    this.changed(entry);
    // A flush that fails is a write that fails, as one in `onData`: the storage gathers writes (256 KiB in the app's), so
    // a small file, or a large one's last part, first reaches the disk here. It said "arrived damaged" for a full disk.
    // The check that throws is one too: the app's closes the file before it reads its digest back (`FileDesk`), and a
    // close or read the storage fails is not bytes that came damaged. Those are only a digest that differs (`false`).
    let ok = false, unstored: { error: unknown } | undefined;
    try {
      const target = await incoming.target;
      await target.flush();
      ok = await target.verify(digest);
    } catch (error) { unstored = { error }; }
    incoming.verifying = false;
    // The check runs beside the session's frames: the sender's abort and a new offer may have taken the file up again
    // from the start. Its answer was the old bytes', and ended the new transfer done with what had come of it.
    if (transferEnded(record) || entry.in !== incoming) return;
    if (ok) {
      record.digest = digest;
      record.confirmed = record.file.size;
      this.end(entry, "done");
      this.sayDone(record.id);
    } else if (unstored) {
      await incoming.target.then((t) => t.discard()).catch(() => {});
      this.end(entry, "failed", storeFailure(unstored.error));
      this.send({ t: "pf-refuse", id: record.id, why: "no-room" });
    } else {
      await incoming.target.then((t) => t.discard()).catch(() => {});
      this.end(entry, "failed", "The file arrived damaged and was deleted. Ask for it again.");
      this.send({ t: "pf-refuse", id: record.id, why: "damaged" });
    }
    this.startNext();
  }

  /**
   * `pf-done` once the host kept the file's done record (`kept`). Not kept (the app gone first), the sender still
   * waits, offers it again on the next session, and the receiver answers from what it kept.
   */
  private sayDone(id: string): void {
    const kept = this.host.kept?.().catch(() => {});
    if (!kept) { this.send({ t: "pf-done", id }); return; }
    void kept.then(() => this.send({ t: "pf-done", id }));
  }

  // ─── Frames ─────────────────────────────────────────────────────────────

  /** A frame from the contact (one of `FILE_FRAMES`). Returns quickly: writing goes on in the background. */
  async handle(frame: Record<string, unknown>): Promise<void> {
    if (!this.attached) return;
    if (frame.t === "pf-room") { if (isInt(frame.max)) this.peerRoomValue = frame.max; return; }
    if (typeof frame.id !== "string" || !ID.test(frame.id)) return;
    const id = frame.id;
    if (frame.t === "pf-offer") return this.onOffer(frame);
    const incoming = this.entries.get(key("in", id)), outgoing = this.entries.get(key("out", id));
    if (frame.t === "pf-data") { if (incoming) this.onData(incoming, frame); return; }
    // Not waited for: the check reads the whole file again (a 4 GiB one about 20 s at 200 MiB/s), and the session's
    // frames come in one queue. Waited for, every text, pong and other file of the chat waited behind it, and a check
    // longer than the contact's three pings (45 s) had the session dropped as dead.
    if (frame.t === "pf-sum") { if (incoming) void this.onSum(incoming, frame); return; }
    if (frame.t === "pf-abort") {
      if (incoming && !transferEnded(incoming.record)) {
        const ranOut = this.ranOutThere(incoming.record);
        await this.discardStored(incoming);
        // The frame says only that it ended: one whose week ran out there ends as it would have here.
        if (ranOut) this.end(incoming, "failed", "The offer expired");
        else { incoming.record.abortedBySender = true; this.end(incoming, "cancelled", "Cancelled by the sender"); }
        this.startNext();
      }
      return;
    }
    if (!outgoing || transferEnded(outgoing.record)) {
      // Asked about a file this side does not send any more (deleted with its message, expired or failed while the
      // receiver was away): it hears so, and ends it. Unanswered, it stayed under way there for good, its bytes kept.
      const asked = frame.t === "pf-accept" || frame.t === "pf-wait";
      if (outgoing?.record.state === "cancelled" ? frame.t !== "pf-refuse" : asked && outgoing?.record.state !== "done") this.send({ t: "pf-abort", id });
      return;
    }
    const { record } = outgoing, out = outgoing.out!;
    switch (frame.t) {
      case "pf-accept": {
        if (!isInt(frame.offset, record.file.size)) return;
        // Paused here before the person there answered: it stays so, and their side hears it is paused.
        if (record.state === "paused" && record.pausedBy === "me") { this.send(this.offerFrame(record, true)); return; }
        const answered = record.state === "asking";
        out.generation++;
        record.confirmed = frame.offset;
        out.next = frame.offset;
        this.refill = 0;
        record.state = "active";
        record.agreed = true;
        record.pausedBy = record.waitingFor = undefined;
        this.changed(outgoing);
        this.wakeHeld();
        if (record.confirmed === record.file.size) void this.sendSum(outgoing);
        else { this.armStall(outgoing); void this.pump(outgoing); }
        // Answered there: one waiting for an answer to be given goes.
        if (answered) this.offerNext();
        return;
      }
      case "pf-wait": {
        // The answer to the paused offer said while the person there still decides: the pause here holds.
        if (record.state === "paused" && record.pausedBy === "me") return;
        // Told again what it already waits for (an older receiver says so each time a file there ends): nothing changes.
        if (frame.why === "paused" ? record.state === "paused" && record.pausedBy === "peer"
          : record.state === "asking" && record.waitingFor === (frame.why === "busy" ? "busy" : "consent")) return;
        out.generation++;
        out.next = record.confirmed;
        out.block = undefined;
        clearTimeout(out.timer);
        if (frame.why === "paused") { record.state = "paused"; record.pausedBy = "peer"; }
        else {
          record.state = "asking";
          record.waitingFor = frame.why === "busy" ? "busy" : "consent";
          // Asked about again there (taken again after it ended): unanswered, it ends with the offer's week again.
          if (record.waitingFor === "consent") record.agreed = undefined;
        }
        this.changed(outgoing);
        this.wakeHeld();
        return;
      }
      case "pf-got": {
        if (!isInt(frame.offset) || frame.offset <= record.confirmed || frame.offset > out.next) return;
        this.refill = this.inFlight();
        this.pace.delivered += frame.offset - record.confirmed;
        record.confirmed = frame.offset;
        // The last chunk this confirms says how long the path took (one sent before a resync says nothing).
        let sample: Outgoing["sends"][number] | undefined;
        while (out.sends.length && out.sends[0].end <= frame.offset) sample = out.sends.shift();
        if (sample?.generation === out.generation) this.pace.paced(sample.at, sample.flight, this.elapsed(), this.floor(), this.host.uplink?.lowestBase());
        this.changed(outgoing, true);
        this.wakeHeld();
        if (record.confirmed === record.file.size) void this.sendSum(outgoing);
        else { this.armStall(outgoing); void this.pump(outgoing); }
        return;
      }
      case "pf-done": {
        // Checked out there. Said again to the offer of a new session too, after which this side is no longer verifying,
        // and to one sent again from the start (Send again on a file that failed here once the contact had it whole):
        // ignored, the file was offered every 30 s for good, a done one there never anything else.
        if (record.state !== "verifying" && record.state !== "offered" && record.confirmed !== record.file.size) return;
        record.confirmed = record.file.size;
        this.end(outgoing, "done");
        return;
      }
      case "pf-refuse": {
        if (frame.why === "too-many" && this.waitForRoom(outgoing)) return;
        const { state, error } = refusalText(String(frame.why), isInt(frame.room) ? frame.room : undefined, record.agreed);
        this.end(outgoing, state, error);
        return;
      }
    }
  }

  private end(entry: Entry, state: TransferState, error?: string): void {
    const { record } = entry;
    record.state = state;
    record.error = error;
    record.pausedBy = record.waitingFor = undefined;
    if (entry.out) {
      entry.out.generation++; clearTimeout(entry.out.timer); clearTimeout(entry.out.wake); entry.out.block = undefined; entry.out.source = undefined; entry.out.sends.length = 0;
      this.moving.delete(entry); this.held.delete(entry);
    }
    if (entry.in) {
      const incoming = entry.in;
      clearTimeout(incoming.timer);
      clearTimeout(incoming.ackTimer);
      incoming.ackTimer = undefined;
      // Its writer goes once the writes under way are done (a host's holds a 256 KiB buffer): every file received kept
      // one until the app quit. One taken again opens a new target.
      void incoming.writing.finally(() => { if (transferEnded(record)) incoming.target = undefined; });
    }
    this.changed(entry);
    if (entry.out) { this.wakeHeld(); this.offerNext(); }
  }

  // ─── What the person does ───────────────────────────────────────────────

  private entry(direction: "in" | "out", id: string): Entry {
    const entry = this.entries.get(key(direction, id));
    if (!entry) throw new Error("No such file transfer");
    return entry;
  }

  /** Takes an offered file. */
  accept(id: string): void {
    const entry = this.entry("in", id);
    if (entry.record.state !== "asking") return;
    entry.record.state = "queued";
    entry.record.consented = entry.record.agreed = true;
    // Its time to live, now to arrive, starts with the answer: one accepted late does not end at once (`sweep`).
    entry.record.since = this.now();
    this.changed(entry);
    this.startIncoming(entry);
  }

  decline(id: string): void {
    const entry = this.entry("in", id);
    if (transferEnded(entry.record)) return;
    void this.discardStored(entry);
    this.end(entry, "declined", "You declined it");
    this.send({ t: "pf-refuse", id, why: "declined" });
    this.startNext();
  }

  /**
   * An offer taken here whose record or message the host could not store: refused, so its sender does not count it
   * delivered and keeps its Retry, and forgotten, so that retry is a new offer here. Nothing of it is reported changed
   * (there is nothing to write it to); what was stored of it is removed.
   */
  refuse(id: string, why: RefuseReason): void {
    const entry = this.entries.get(key("in", id));
    if (!entry || transferEnded(entry.record)) return;
    this.entries.delete(key("in", id));
    this.track(entry);
    const incoming = entry.in!;
    entry.record.state = "failed";
    clearTimeout(incoming.timer);
    clearTimeout(incoming.ackTimer);
    incoming.dropped = true;
    void incoming.writing.then(() => incoming.target?.then((t) => t.discard())).catch(() => {});
    this.send({ t: "pf-refuse", id, why });
    this.startNext();
  }

  pause(direction: "in" | "out", id: string): void {
    const entry = this.entry(direction, id), { record } = entry;
    if (transferEnded(record) || record.state === "verifying" || (record.state === "paused" && record.pausedBy === "me")) return;
    if (direction === "in" && record.state === "asking") return;
    // Arrived whole (offered again after a restart or a switch while it was checked there): paused, it could be cancelled.
    if (sentWhole(record)) return;
    // Not offered yet (waiting its turn): it stays so, paused here alone, and is offered once resumed.
    if (entry.out && record.state === "queued") entry.out.unoffered = true;
    record.state = "paused";
    record.pausedBy = "me";
    if (entry.out?.unoffered) entry.out.generation++;
    else if (entry.out) { entry.out.generation++; entry.out.next = record.confirmed; entry.out.block = undefined; clearTimeout(entry.out.timer); this.send(this.offerFrame(record, true)); }
    else { this.send({ t: "pf-wait", id, why: "paused" }); void this.checkpoint(entry); this.startNext(); }
    this.changed(entry);
    if (entry.out) this.wakeHeld();
  }

  resume(direction: "in" | "out", id: string): void {
    const entry = this.entry(direction, id), { record } = entry;
    if (record.state !== "paused" || record.pausedBy !== "me") return;
    record.pausedBy = undefined;
    record.state = "queued";
    if (direction === "in") record.since = this.now();
    this.changed(entry);
    // One the contact was never offered waits its turn, as when it was sent.
    if (direction === "out") { if (entry.out!.unoffered) this.offerIfRoom(entry); else if (this.attached) this.announce(entry); }
    else this.startIncoming(entry);
  }

  cancel(direction: "in" | "out", id: string): void {
    const entry = this.entry(direction, id);
    if (transferEnded(entry.record)) return;
    if (direction === "out") {
      if (!this.send({ t: "pf-abort", id })) this.unsaid.add(id);
      this.end(entry, "cancelled", "You cancelled it");
    } else {
      void this.discardStored(entry);
      this.end(entry, "cancelled", "You cancelled it");
      this.send({ t: "pf-refuse", id, why: "cancelled" });
      this.startNext();
    }
  }

  /** A sent file that failed, offered again from the start under its id. */
  retry(id: string): void {
    const entry = this.entry("out", id), { record } = entry;
    if (record.state !== "failed") return;
    // The digest is taken again from the source: the one sent last time may be what was wrong.
    Object.assign(record, { state: "queued", confirmed: 0, error: undefined, digest: undefined, agreed: undefined, since: this.now() });
    clearTimeout(entry.out!.timer); clearTimeout(entry.out!.wake);
    entry.out = { next: 0, sent: 0, generation: entry.out!.generation + 1, sends: [] };
    this.changed(entry);
    this.offerIfRoom(entry);
  }

  /**
   * "Send again": a sent file that failed, or stopped moving, is offered again now (or on the next session). The
   * receiver answers from what it holds, so it goes on from there, never twice in the chat: same id, same message.
   * True when it went now.
   */
  resend(id: string): boolean {
    const entry = this.entry("out", id), { record } = entry;
    if (record.state === "failed") { this.retry(id); return this.attached; }
    if (transferEnded(record)) return false;
    if (record.state === "paused" && record.pausedBy === "me") { this.resume("out", id); return this.attached; }
    if (!this.attached) return false;
    // Not offered yet: it waits its turn, offered past the others it would be refused as one too many.
    if (record.state === "queued") this.offerIfRoom(entry);
    else this.announce(entry);
    return true;
  }

  /**
   * "Ask again": a file that stopped arriving is asked for again from where it stands here. No new frame: a receiver's
   * `pf-accept` already moves any files/3 sender to its offset.
   * True when it went now.
   */
  request(id: string): boolean {
    const entry = this.entry("in", id), { record } = entry;
    if (transferEnded(record) || record.state === "asking" || record.state === "verifying") return false;
    if (record.state === "paused") {
      if (record.pausedBy !== "me") return false;
      this.resume("in", id);
      return this.attached;
    }
    if (!this.attached) return false;
    if (record.state === "queued") this.startIncoming(entry);
    else void this.askAgain(entry);
    return true;
  }

  /** Forgets a transfer (its message was deleted): an unfinished one is cancelled on both sides first. */
  forget(direction: "in" | "out", id: string): void {
    const entry = this.entries.get(key(direction, id));
    if (!entry) return;
    if (!transferEnded(entry.record)) this.cancel(direction, id);
    this.entries.delete(key(direction, id));
    // Out of `unended`, and what it counted among the files taken without asking with it.
    this.track(entry);
  }
}
