import {
  ChatFiles,
  FILE_LIMITS,
  claimedTime,
  fileMessageText,
  formatFileSize,
  randomBytes,
  sentWhole,
  toBase64Url,
  transferEnded,
  transferStalled,
  type FileInfo,
  type FileTransferRecord,
  type IncomingTarget,
  type OfferDecision,
  type OutgoingSource,
  type WireReply,
} from "@ghostly/core";
import { blobDigest, fileBytes, fileBytesOf } from "../shared/fileBytes";
import { fileStore, type StoredFile } from "../shared/idb";
import { FileAppender, endedTransfer, readStored, removeStored } from "../shared/storedFiles";
import type { FileTransferView, MessageFile, StoredMessage } from "../shared/types";
import { receivedPairedReply } from "../shared/replies";
import { fileWire } from "./messageDetails";
import { PAYMENT_LINE_ID } from "./nodeTypes";

/** What the desk needs from the peer: the chat's link and bookkeeping, its messages, and the views. */
export interface FileDeskDeps {
  /** Sends a files/3 frame on the chat's open session; false when there is none. */
  send(linkId: string, frame: Record<string, unknown>): boolean;
  /** Resolves once the chat's open session can take another data frame (its send budget has room). */
  /** A file's bytes on the chat's session, in the form it agreed (`GhostLink.sendFileData`). Absent: `pf-data` frames through `send`. */
  sendData?(linkId: string, id: string, offset: number, data: Uint8Array): boolean;
  writable?(linkId: string): Promise<void> | undefined;
  /** Bytes the contact sent that are stored here without asking (files/2 included): the budget files/3 fills. */
  receivedBytes(linkId: string): number;
  /** Wire ids this chat used already, in either direction. */
  wireIds(linkId: string): Set<string> | undefined;
  /** A message the person deleted here, or any of a blocked contact's (`setContactBlocked`): a transfer for it is not taken. */
  deleted(linkId: string, messageId: string): boolean;
  /** A message the chat holds already (a new file must not take the id of the contact's text, say). */
  messageExists?(linkId: string, messageId: string): Promise<boolean>;
  /** A wire id that names a message of mine in the chat (`GhostlyNode.namesMine`): a contact's file never takes it. */
  namesMine?(linkId: string, wireId: string): Promise<boolean>;
  storeMessage(message: StoredMessage): Promise<void>;
  /** Changes a stored message in place (`db.patchMessage`); nothing happens to one that is not there. */
  patchMessage?(linkId: string, messageId: string, change: (message: StoredMessage) => Partial<StoredMessage> | null): Promise<void>;
  /**
   * The place in the chat of something that arrives now (WISP 400, requirement 10), taken at once. An offer's message
   * is stored a few steps of storage later (is there room, its record): without its place taken as the offer comes,
   * a text that came after the offer was placed above the file.
   */
  place?(linkId: string): number;
  transfers: Map<string, FileTransferView>;
  changed(delayMs?: number): void;
  /**
   * A transfer of this chat's changed (its offer, its progress, any other step): the next state (after `delayMs`) builds
   * this chat's view again, not every chat's. Absent: `changed(delayMs)`.
   */
  changedIn?(linkId: string, delayMs?: number): void;
  /**
   * The state to the app now, not after `changed`'s wait: for a transfer the app must have before its message. It builds
   * this chat's view again, not every chat's.
   */
  flush?(linkId: string): void;
  /** A transfer ended, either way: its local file id and how (for the message's details). */
  /** `seen`: this desk saw the transfer under way before it ended (not a finished one shown again on a restart). */
  settled?(linkId: string, fileId: string, record: FileTransferRecord, seen: boolean): void;
  /**
   * Bytes still to come of the group files this device fetches (`GroupFileDesk.stillComing`): an offer is taken
   * without asking only where it fits beside them too. Absent: none.
   */
  groupsComing?(): number;
  /**
   * A chat whose contact is blocked here (`setContactBlocked`): what it is sending stays where it stands, answered
   * nothing (`send`), so its view says so (`FileTransferView.blocked`) and it holds no room (`stillComing`). Absent: none.
   */
  blocked?(linkId: string): boolean;
}

/** Why a file still coming from a contact blocked here is not asked for, resumed or taken (`FileDesk.act`). */
export const BLOCKED_FILE = "You blocked this contact. Unblock them to receive it";

interface Chat {
  files: ChatFiles;
  /** Wire id of a received file → its local id. Changed only through `link` and `unlink`, which keep `wireOf` with it. */
  local: ReadonlyMap<string, string>;
  /**
   * `local` read backwards: a received file's local id → its wire id, so an action on it finds its file at once. Walking
   * `local` for it cost each accept, pause, cancel or delete ~9 ms at 100,000 files received in the chat.
   */
  wireOf: Map<string, string>;
  /**
   * Local ids that several wire ids in `local` name (none should: each is new, random or its stored file's), with how
   * many: `wireOf` can't say which came first, so `local` is walked for them as before (`wireIdOf`).
   */
  sharedLocal: Map<string, number>;
  /** Wire id of an offer not stored yet → the place taken for its message as it came (`place`). */
  places: Map<string, number>;
  /**
   * Wire id of a file the contact said on the DHT floor whose offer has not come yet (WISP 403 § Files) → its local
   * id and when it was said. Its message and bubble are there; the offer that comes live takes them over.
   */
  announced: Map<string, { local: string; at: number }>;
  /**
   * Wire id of a file said on the floor whose bubble ended here (refused here, or its week ran out) → its local id. Its
   * sender still has it: an offer that comes for it later takes that bubble over, as one said on the floor would.
   */
  withdrawn: Map<string, string>;
  /** Writes to the database, in order. */
  saving: Promise<void>;
  lastSaved: Map<string, number>;
  /** By local id: the newest progress the 2 s held back, and the write waiting for them to be up. */
  unsaved: Map<string, { record: FileTransferRecord; timer: ReturnType<typeof setTimeout> }>;
  /** By local id: the newest state of a transfer the database refused to write (a full disk), and the look again for it. */
  refused: Map<string, FileStateFields>;
  /** By local id: a file that finished before this run and is not reported ended yet (`restore`): the next session does. */
  unreported: Map<string, { direction: "in" | "out"; id: string }>;
  rewrite?: ReturnType<typeof setTimeout>;
}

/**
 * A transfer's speed: its last sample, when its bytes last moved, the time between their moves (`speedQuietMs`), and the
 * time its moves closer than `MOVE_GAP_MIN_MS` have run since its last gap.
 */
interface Speed { bytes: number; at: number; rate: number; moved: number; gap?: number; close?: number }

type FileStateFields = Parameters<typeof fileStore.patch>[1];

/** Local id of a file sent: the same shape files/2 uses. */
export const outgoingFileId = (linkId: string, wireId: string) => `${linkId}-out-${wireId}`;

/** A file said on the DHT floor whose offer does not come within this long is shown as not coming (an offer's week). */
const ANNOUNCED_FOR_MS = 7 * 24 * 60 * 60_000;

/**
 * Why this device refused the offer of a file said on the floor, as the bubble's error keeps it: no room, or too many
 * files waiting for the person, each with its own next step in the app (errorText.ts); else that it was refused.
 */
const floorRefusal = (why: unknown): string =>
  why === "no-room" ? "No room on this device for this file" : why === "too-many" ? "Too many files are waiting here" : "It was refused here";

/** The files/3 frames a receiver sends about a file it is sent (`ChatFiles.handle`'s answers to the sender). */
const ANSWERS_TO_MINE = new Set<unknown>(["pf-accept", "pf-wait", "pf-got", "pf-done", "pf-refuse"]);

/** Progress is written to the database at most this often; every change of state is written at once. */
const SAVE_EVERY_MS = 2_000;

/**
 * The clock of a transfer's durations kept in memory (when it last moved, its speed, its last progress write): monotonic,
 * so the device's clock set back mid-transfer neither hides it stuck nor freezes its speed for as long as the step.
 */
const elapsed = () => performance.now();

/**
 * A file whose bytes have not moved for this long, or for four of the gaps it showed between their moves when that is
 * longer (at most half the stall minute), shows no speed (nor time left) until they move again. Its speed is taken only
 * when they move: a path gone quiet kept the last one, "9.4 MB/s · 20 s left", until the file read as stuck a minute
 * later. The gaps are measured, not read from the speed: a slow path confirms every chunk (`FILE_LIMITS.ackWaitMs`), not
 * every `ackEveryBytes`, and a window taken from that kept "5 kB/s · 9 min left" up to the stall minute.
 */
const SPEED_QUIET_MS = 5_000;
const speedQuietMs = (speed: Speed) => Math.min(FILE_LIMITS.stallMs / 2, Math.max(SPEED_QUIET_MS, 4 * (speed.gap ?? 0)));
/**
 * Moves closer than this are one burst: the gap after it counts, not the ones inside it. Close moves that run this long
 * count as one gap this long: a path that sped up forgets its slow gaps (5 kB/s, then 1 MB/s, kept the speed 13 s).
 */
const MOVE_GAP_MIN_MS = 500;
const moveGap = (speed: Speed, gap: number) => { speed.gap = speed.gap ? speed.gap * 0.6 + gap * 0.4 : gap; speed.close = 0; };

/** A transfer's state the database refused is written again this often, until it goes (`FileDesk.save`). */
const REWRITE_AFTER_MS = 5_000;

/**
 * The views of transfers that ended the states carry, the newest of each kind: finished, and ended otherwise (failed,
 * declined, cancelled; `FileDesk.finished`). Enough for a burst (a multi-send the contact declines, a bot cancelling
 * what it is offered) to read from its views while it is new; older ones read from their records.
 */
const ENDED_VIEWS_KEPT = 16;

export type FileDeskAction = "accept" | "decline" | "pause" | "resume" | "cancel" | "retry" | "resend" | "request";

/** A received file's wire id now names this local id (`Chat.local`), and `wireOf` says so backwards. */
function link(chat: Chat, wireId: string, localId: string): void {
  if (chat.local.get(wireId) === localId) return;
  unlink(chat, wireId);
  (chat.local as Map<string, string>).set(wireId, localId);
  if (!chat.wireOf.has(localId)) chat.wireOf.set(localId, wireId);
  else chat.sharedLocal.set(localId, (chat.sharedLocal.get(localId) ?? 1) + 1);
}

/** This wire id names no received file any more (`Chat.local`), nor does `wireOf` backwards. */
function unlink(chat: Chat, wireId: string): void {
  const localId = chat.local.get(wireId);
  if (localId === undefined) return;
  (chat.local as Map<string, string>).delete(wireId);
  const shared = chat.sharedLocal.get(localId);
  if (shared === undefined) chat.wireOf.delete(localId);
  else if (shared > 2) chat.sharedLocal.set(localId, shared - 1);
  else {
    // One wire id is left for it: the one walking `local` finds.
    chat.sharedLocal.delete(localId);
    chat.wireOf.set(localId, [...chat.local].find(([, local]) => local === localId)![0]);
  }
}

/**
 * The wire id of a received file, by its local id: the first that names it in `local`, as walking it finds. Walked only
 * for a local id several name; else read from `wireOf` at once.
 */
function wireIdOf(chat: Chat, localId: string): string | undefined {
  if (chat.sharedLocal.has(localId)) return [...chat.local].find(([, local]) => local === localId)?.[0];
  return chat.wireOf.get(localId);
}

/**
 * files/3 for every chat of this profile (WISP 501 rev 0.3): each chat's `ChatFiles`, the bytes in file
 * storage, the records in the files store (so a transfer resumes after a restart), the chat message a file
 * shows as, and the transfer the UI reads.
 */
export class FileDesk {
  private readonly chats = new Map<string, Chat>();
  private readonly speeds = new Map<string, Speed>();
  /** By local id: when its bytes last moved (for the stall rule), and whether it then waited on a person. */
  private readonly moved = new Map<string, { at: number; waiting?: boolean }>();
  /** Unfinished when the app started, and not moved since. */
  private readonly restored = new Set<string>();
  /** A look again when a transfer would count as stuck, by local id. */
  private readonly stallChecks = new Map<string, ReturnType<typeof setTimeout>>();
  /** A look again when a transfer showing a speed would have gone quiet (`SPEED_QUIET_MS`), by local id. */
  private readonly speedChecks = new Map<string, { timer: ReturnType<typeof setTimeout>; due: number }>();
  /** Offers being decided, and taken until their record is kept: the room they will take, before it counts itself. */
  private readonly deciding = new Set<{ linkId: string; id: string; size: number; again: boolean }>();
  /** Received files whose offer waits for the person, by local id: the room they show is read again (`rooms`). */
  private readonly asking = new Set<string>();
  /** Ends what was said on the floor and never offered (`sweepAnnounced`), from the first one said. */
  private announcedSweeper?: ReturnType<typeof setInterval>;

  constructor(private readonly deps: FileDeskDeps) {}

  /** The chat's files, made the first time they are needed. */
  private chat(linkId: string): Chat {
    let chat = this.chats.get(linkId);
    if (chat) return chat;
    const made: Chat = { local: new Map(), wireOf: new Map(), sharedLocal: new Map(), places: new Map(), announced: new Map(), withdrawn: new Map(), saving: Promise.resolve(), lastSaved: new Map(), unsaved: new Map(), refused: new Map(), unreported: new Map(), files: undefined as unknown as ChatFiles };
    made.files = new ChatFiles({
      send: (frame) => { this.refusedHere(made, frame); return this.deps.send(linkId, frame); },
      decide: (file, again) => this.decide(linkId, file, again),
      openTarget: (record) => this.openTarget(linkId, record),
      openSource: (record) => this.openSource(linkId, record),
      changed: (record, transferred, progress) => { this.counted(linkId, record); this.changed(linkId, record, transferred, progress); },
      // A change of state is written at once (`changed`): the chat's writes so far hold it.
      kept: () => made.saving,
      room: async () => (await fileBytes()).room(),
      ...(this.deps.sendData && { sendData: (id: string, offset: number, data: Uint8Array) => this.deps.sendData!(linkId, id, offset, data) }),
      writable: () => this.deps.writable?.(linkId),
      batchConfirms: true,
    });
    this.chats.set(linkId, made);
    chat = made;
    return chat;
  }

  /**
   * At start: the chat's unfinished and finished files/3 transfers, as they were kept. One that ended before this run is
   * reported ended already, unless it finished and `unsettled` names it: a sent file whose message never got its
   * receipt, which its next session gives (`unreported`). `blocked`: its contact is blocked here (the chat is not among
   * the node's yet, for `FileDeskDeps.blocked` to tell).
   */
  restore(linkId: string, files: StoredFile[], unsettled: ReadonlySet<string> = new Set(), blocked = false): void {
    const records: FileTransferRecord[] = [];
    const chat = this.chat(linkId);
    for (const file of files) {
      // Said on the floor, its offer not come yet: its bubble waits again (one withdrawn keeps the end it was given).
      if (file.announced && !file.wire3 && file.direction === "in") {
        if (!file.transfer) this.announcedHere(chat, file.announced, file.id, file.metadata?.size ?? 0, file.createdAt);
        else { link(chat, file.announced, file.id); chat.withdrawn.set(file.announced, file.id); }
        continue;
      }
      if (!file.wire3) continue;
      records.push(file.wire3);
      if (file.wire3.direction === "in") link(chat, file.wire3.id, file.id);
      if (!transferEnded(file.wire3)) this.restored.add(file.id);
      else if (file.wire3.state !== "done" || !unsettled.has(file.id)) {
        this.ended.add(file.id);
        // A sent one that ended cancelled or declined before this run (no session reports it): its staged copy
        // goes now, one an older version kept or whose drop a quit cut off.
        if (file.wire3.direction === "out" && (file.wire3.state === "cancelled" || file.wire3.state === "declined") && file.bytes) this.dropStaged(chat, file.id);
      } else chat.unreported.set(file.id, { direction: file.wire3.direction, id: file.wire3.id });
      // Ended (done, failed, declined, cancelled): no transfer. A file with none reads as finished, or as its record
      // says it ended (`endedFileTransfer`). A view for each would go into every state the engine builds, so each state
      // would cost more with every file the chat ever had: 5,000 ended files made each state 641 KB, 13.6 ms to copy.
      if (transferEnded(file.wire3)) continue;
      this.deps.transfers.set(file.id, this.view(linkId, chat, file.wire3, file.wire3.confirmed, transferStalled(file.wire3, elapsed(), this.restored.has(file.id), elapsed()), blocked));
    }
    // Held for a blocked contact, what arrives does not run out its week (`holdIncoming`).
    chat.files.holdIncoming(blocked);
    chat.files.restore(records);
  }

  /** A session that agreed files/3 opened (again, after a switch), or closed. */
  session(linkId: string, open: boolean): void {
    const chat = this.chat(linkId);
    if (open) chat.files.attach(); else chat.files.detach();
    // Cut: what was confirmed last is kept now, before a restart can come, not up to 2 s of it lost.
    if (!open) for (const [id, { record }] of [...chat.unsaved]) this.save(chat, id, record);
    // What it changes: the files not ended, and those that finished before this run with their end not reported yet. An
    // ended one's view stays as it is; walking all of them cost each switch of path ~120 ms at 100,000 files.
    for (const record of chat.files.unendedRecords()) this.show(linkId, chat, record, chat.files.transferred(record.direction, record.id));
    for (const [local, { direction, id }] of [...chat.unreported]) {
      chat.unreported.delete(local);
      const record = chat.files.get(direction, id);
      if (record) this.show(linkId, chat, record, chat.files.transferred(direction, id));
    }
    if (this.deps.changedIn) this.deps.changedIn(linkId);
    else this.deps.changed();
  }

  handle(linkId: string, frame: Record<string, unknown>): Promise<void> {
    const chat = this.chat(linkId);
    // The contact's room comes after the session opened: the chat's view (`peerFileRoom`) is built again with it.
    if (frame.t === "pf-room") {
      const before = chat.files.peerRoom;
      return chat.files.handle(frame).then(() => {
        if (chat.files.peerRoom === before) return;
        if (this.deps.changedIn) this.deps.changedIn(linkId);
        else this.deps.changed();
      });
    }
    // A file said on the floor and deleted on the sender's side before it went live: its bubble says so here.
    if (frame.t === "pf-abort" && typeof frame.id === "string" && chat.announced.has(frame.id) && !chat.files.get("in", frame.id)) {
      this.withdrawn(chat, frame.id, "Cancelled by the sender");
      return Promise.resolve();
    }
    // A new offer takes its message's place now, in the order frames come, before anything is awaited.
    const id = frame.t === "pf-offer" && typeof frame.id === "string" ? frame.id : undefined;
    // The offer of a file said on the floor whose bubble ended here: it waits for this offer again.
    const ended = id !== undefined && !chat.files.get("in", id) ? chat.withdrawn.get(id) : undefined;
    if (ended !== undefined) {
      chat.withdrawn.delete(id!);
      this.announcedHere(chat, id!, ended, this.deps.transfers.get(ended)?.size ?? 0, Date.now());
    }
    // The offer of a file said on the floor takes its bubble; one refused here leaves it saying so.
    if (id !== undefined && chat.announced.has(id)) return chat.files.handle(frame).finally(() => { if (chat.announced.has(id) && !chat.files.get("in", id)) this.withdrawn(chat, id, "It was refused here"); });
    if (id === undefined || !this.deps.place || chat.local.has(id) || chat.places.has(id)) return chat.files.handle(frame);
    chat.places.set(id, this.deps.place(linkId));
    // An offer that was refused has no message: its place is let go.
    return chat.files.handle(frame).finally(() => { if (!chat.local.has(id)) chat.places.delete(id); });
  }

  /**
   * Whether a frame answers a file this chat sends (taken, waited for, confirmed, checked, refused), or says the room the
   * contact has for them: what a blocked contact still sends that reaches this desk (`GhostlyNode`'s `onFilesFrame`). One
   * that names no file sent here is not about one of mine, and stays unanswered as the rest of its frames do.
   */
  answersMine(linkId: string, frame: Record<string, unknown>): boolean {
    if (frame.t === "pf-room") return true;
    if (!ANSWERS_TO_MINE.has(frame.t) || typeof frame.id !== "string") return false;
    return !!this.chats.get(linkId)?.files.get("out", frame.id);
  }

  /**
   * Whether a frame this side sends is a receiver's (an answer about a file the contact sends, or the room here): what a
   * blocked contact's chat does not say (`GhostlyNode`'s `send`). Said, a file arriving from it when it was blocked was
   * asked for again every quiet spell (`pf-accept`), and the contact sent its bytes again each time, all dropped here.
   */
  receiverFrame(frame: Record<string, unknown>): boolean {
    return frame.t === "pf-room" || ANSWERS_TO_MINE.has(frame.t);
  }

  /**
   * A file the contact said on the DHT floor (WISP 403 § Files), whose message is stored under `peer_<wireId>` with
   * this local id: its bubble waits for the offer, which takes it over when it comes live (no second message). False:
   * this chat knows that wire id already (its offer came first, or another file has it), and nothing is to be stored.
   */
  announce(linkId: string, wireId: string, localId: string, size: number): boolean {
    const chat = this.chat(linkId);
    if (chat.local.has(wireId) || chat.places.has(wireId) || chat.files.get("in", wireId)) return false;
    this.announcedHere(chat, wireId, localId, size, Date.now());
    this.deps.changed();
    return true;
  }

  /** The local id of a file said on the floor whose offer has not come, if this wire id is one; forgotten here. */
  takeAnnounced(linkId: string, wireId: string): string | undefined {
    const chat = this.chats.get(linkId), said = chat?.announced.get(wireId);
    if (!chat || !said) return undefined;
    chat.announced.delete(wireId);
    unlink(chat, wireId);
    this.deps.transfers.delete(said.local);
    return said.local;
  }

  private announcedHere(chat: Chat, wireId: string, localId: string, size: number, at: number): void {
    link(chat, wireId, localId);
    chat.announced.set(wireId, { local: localId, at });
    // No direction: nothing to pause or cancel here before its offer comes.
    this.deps.transfers.set(localId, { state: "transferring", stage: "waiting", transferred: 0, size });
    if (this.announcedSweeper) return;
    this.announcedSweeper = setInterval(() => this.sweepAnnounced(), FILE_LIMITS.sweepEveryMs);
    // A headless app (the CLI) is not kept running for it.
    (this.announcedSweeper as { unref?: () => void }).unref?.();
  }

  /** This device refuses the offer of a file said on the floor: its bubble ends, saying why (`floorRefusal`). */
  private refusedHere(chat: Chat, frame: Record<string, unknown>): void {
    if (frame.t === "pf-refuse" && typeof frame.id === "string") this.withdrawn(chat, frame.id, floorRefusal(frame.why));
  }

  /** A file said on the floor will not come (cancelled by its sender, refused here, or never offered within a week). */
  private withdrawn(chat: Chat, wireId: string, error: string): void {
    const said = chat.announced.get(wireId);
    if (!said) return;
    chat.announced.delete(wireId);
    chat.withdrawn.set(wireId, said.local);
    const view = this.deps.transfers.get(said.local);
    const transfer = { state: "failed" as const, transferred: 0, size: view?.size ?? 0, error };
    this.deps.transfers.set(said.local, transfer);
    chat.saving = chat.saving.then(() => fileStore.patch(said.local, { transfer })).catch(() => {});
    this.deps.changed();
  }

  /** Whether files/3 is live in this chat, and what the contact said it can take. */
  status(linkId: string): { live: boolean; peerRoom: number | null } {
    const files = this.chats.get(linkId)?.files;
    return { live: !!files?.live, peerRoom: files?.peerRoom ?? null };
  }

  /** A files/3 transfer of this chat's under way on its session: offered, moving, or being checked. */
  moving(linkId: string): boolean {
    const files = this.chats.get(linkId)?.files;
    return !!files?.live && files.underWay();
  }

  /**
   * Offers a file whose record and bytes are stored under its local id (`outgoingFileId`). Offered before (Retry, a
   * restart): an unfinished transfer is taken over and offered again, a failed one sent again; never a second one.
   */
  async offer(linkId: string, file: MessageFile, wireId: string, timestamp: number, reply?: WireReply, forwarded?: number): Promise<void> {
    const chat = this.chat(linkId);
    const stored = await fileStore.get(file.id);
    if (!stored) throw new Error("The file is gone");
    const existing = chat.files.get("out", wireId);
    if (existing) {
      if (existing.state === "done") return;
      if (existing.state === "declined" || existing.state === "cancelled") throw new Error(existing.error ?? "It was cancelled");
      // Not running (a restart, a link that went) or failed: sent again, from what the contact holds.
      chat.files.resend(wireId);
      const current = chat.files.get("out", wireId);
      if (current) this.show(linkId, chat, current, chat.files.transferred("out", wireId));
      this.deps.changed();
      return;
    }
    chat.files.offer({ id: wireId, name: file.name, size: file.size, mime: file.mime, timestamp, ...(file.voice && { voice: file.voice }), ...(file.video && { video: file.video }), ...(file.image && { image: file.image }), ...(reply && { reply }), ...(forwarded && { forwarded }) }, stored.digest);
  }

  /**
   * The person answers an offer, or pauses, resumes, cancels or sends again a transfer. `resend` (sending) and
   * `request` (receiving) push one that stopped moving: false when no session is open, and it goes on the next one.
   */
  act(linkId: string, fileId: string, action: FileDeskAction): boolean {
    const chat = this.chat(linkId);
    const out = fileId.startsWith(`${linkId}-out-`);
    const wireId = out ? fileId.slice(`${linkId}-out-`.length) : wireIdOf(chat, fileId);
    const record = wireId && chat.files.get(out ? "out" : "in", wireId);
    if (!wireId || !record) throw new Error("No such file transfer");
    const direction = out ? "out" : "in";
    this.refuseBlocked(linkId, record, action);
    switch (action) {
      case "accept": if (!out) chat.files.accept(wireId); break;
      case "decline": if (!out) chat.files.decline(wireId); break;
      case "pause": chat.files.pause(direction, wireId); break;
      case "resume": chat.files.resume(direction, wireId); break;
      // Arrived whole: too late to cancel, it ends done on both sides (the bubble shows no Cancel then).
      case "cancel": if (!sentWhole(record)) chat.files.cancel(direction, wireId); break;
      case "retry": if (out) chat.files.retry(wireId); break;
      case "resend": case "request": {
        if ((action === "resend") !== out) throw new Error(out ? "A file you sent is sent again, not asked for" : "A file you receive is asked for again, not sent");
        const now = out ? chat.files.resend(wireId) : chat.files.request(wireId);
        // Pushed: it counts as stuck again only after another quiet spell.
        this.restored.delete(fileId);
        this.moved.set(fileId, { at: elapsed() });
        const current = chat.files.get(direction, wireId);
        if (current) this.show(linkId, chat, current, chat.files.transferred(direction, wireId));
        this.deps.changed();
        return now;
      }
    }
    return chat.files.live;
  }

  /**
   * A file still coming from a contact blocked here is held where it stands (`FileTransferView.blocked`): asking for it,
   * resuming or taking it is refused, as nothing of it would be said to the contact (`send`). Before, the action was
   * taken and did nothing, and the file read as transferring for good.
   */
  private refuseBlocked(linkId: string, record: FileTransferRecord, action: FileDeskAction): void {
    if (record.direction !== "in" || record.state === "verifying" || transferEnded(record) || !this.deps.blocked?.(linkId)) return;
    if (action === "accept" || action === "resume" || action === "request") throw new Error(BLOCKED_FILE);
  }

  /**
   * The chat's contact was blocked or unblocked here (`setContactBlocked`): its files are shown again (blocked, or as
   * they stand), and the offers waiting show the room they leave or take again (`stillComing`).
   */
  blockChanged(linkId: string): void {
    const chat = this.chats.get(linkId);
    if (!chat) return;
    // Held, its files' idle time stops counting, as with no session: a week of the block does not end them.
    chat.files.holdIncoming(!!this.deps.blocked?.(linkId));
    for (const record of chat.files.records()) this.show(linkId, chat, record, chat.files.transferred(record.direction, record.id));
    void this.rooms();
    if (this.deps.changedIn) this.deps.changedIn(linkId);
    else this.deps.changed();
  }

  /**
   * The person takes a file offered here. The room this device has left is read again first, as an offer is decided
   * (`weigh`): the room an offer shows was read when it came, and files taken since may have used it. One that does not
   * fit now, beside what the files already taken still need, is not started: it keeps waiting, the offers waiting show
   * the room read, and the person can make room and take it then. Before, it started anyway and failed part way on a
   * full disk, the bytes that came thrown away.
   */
  async accept(linkId: string, fileId: string): Promise<boolean> {
    const chat = this.chat(linkId);
    const wireId = fileId.startsWith(`${linkId}-out-`) ? undefined : wireIdOf(chat, fileId);
    const offered = wireId && chat.files.get("in", wireId);
    if (offered) this.refuseBlocked(linkId, offered, "accept");
    if (wireId && chat.files.get("in", wireId)?.state === "asking") {
      const room = await (await fileBytes()).room().catch(() => null);
      const record = chat.files.get("in", wireId);
      const coming = room === null ? 0 : this.stillComing({}, room);
      if (room !== null && record?.state === "asking" && record.file.size + coming > room) {
        void this.rooms(room);
        // It fits the free space, not beside the files still coming: said so, with the room left beside them. Before,
        // "No room (38.9 MB free)" for a 27.3 MB file, and the person was told to free space the disk already had.
        // With the file's size and what still comes, for the CLI to say what fills the room in its own words.
        const free = formatFileSize(room);
        throw Object.assign(new Error(record.file.size <= room
          ? `No room on this device for this file beside the files still coming (${formatFileSize(Math.max(0, room - coming))} left of ${free} free)`
          : `No room on this device for this file (${free} free)`), { room, size: record.file.size, coming });
      }
    }
    return this.act(linkId, fileId, "accept");
  }

  /** Shows a files/3 transfer's own view again; false when this local file has none. */
  reshow(linkId: string, fileId: string): boolean {
    const chat = this.chats.get(linkId);
    if (!chat) return false;
    const out = fileId.startsWith(`${linkId}-out-`);
    const wireId = out ? fileId.slice(`${linkId}-out-`.length) : wireIdOf(chat, fileId);
    const record = wireId && chat.files.get(out ? "out" : "in", wireId);
    if (!wireId || !record) return false;
    this.show(linkId, chat, record, chat.files.transferred(record.direction, wireId));
    this.deps.changed();
    return true;
  }

  /** Whether this local file is a files/3 transfer, and not finished. */
  active(linkId: string, fileId: string): boolean {
    const chat = this.chats.get(linkId);
    if (!chat) return false;
    const out = fileId.startsWith(`${linkId}-out-`);
    const wireId = out ? fileId.slice(`${linkId}-out-`.length) : wireIdOf(chat, fileId);
    const record = wireId && chat.files.get(out ? "out" : "in", wireId);
    return !!record && !transferEnded(record);
  }

  /** The message of a file was deleted here: an unfinished transfer ends on both sides, and is forgotten. */
  forget(linkId: string, fileId: string): void {
    const chat = this.chats.get(linkId);
    if (!chat) return;
    const out = fileId.startsWith(`${linkId}-out-`);
    const wireId = out ? fileId.slice(`${linkId}-out-`.length) : wireIdOf(chat, fileId);
    if (!wireId) return;
    chat.files.forget(out ? "out" : "in", wireId);
    clearTimeout(chat.unsaved.get(fileId)?.timer);
    chat.unsaved.delete(fileId);
    chat.refused.delete(fileId);
    if (!out) { unlink(chat, wireId); chat.announced.delete(wireId); chat.withdrawn.delete(wireId); }
    this.speeds.delete(fileId);
    this.unwatch(fileId);
  }

  /** Offers nobody answered in a week end (each chat's own sweep does it while its session is open), and so do files said on the floor. */
  sweep(): void {
    for (const chat of this.chats.values()) chat.files.sweep();
    this.sweepAnnounced();
  }

  /**
   * Said on the floor and never offered live within the week an offer waits: it is not coming. Run every
   * `FILE_LIMITS.sweepEveryMs` from the first one said (`announcedHere`): nothing called `sweep`, so its bubble waited for good.
   */
  private sweepAnnounced(): void {
    const now = Date.now();
    for (const chat of this.chats.values()) {
      for (const [wireId, said] of [...chat.announced]) if (now - said.at > ANNOUNCED_FOR_MS) this.withdrawn(chat, wireId, "It did not come within a week");
    }
  }

  /**
   * The chat went away: its transfers stop here. An unfinished one ends on the contact's side too, as deleting its
   * message does, on the session while it is still up: one never told stayed under way there for good, its part kept.
   * Called before the chat's link goes, so what is said still finds it. True when an end was said on the session.
   */
  drop(linkId: string): boolean {
    const chat = this.chats.get(linkId);
    // The waiting ones first: a received one cancelled would otherwise start the next waiting one, accepting it.
    const records = chat?.files.records().sort((a, b) => Number(b.state === "queued") - Number(a.state === "queued")) ?? [];
    const said = !!chat?.files.live && records.some((record) => !transferEnded(record));
    for (const record of records) chat!.files.forget(record.direction, record.id);
    chat?.files.detach();
    for (const { timer } of chat?.unsaved.values() ?? []) clearTimeout(timer);
    clearTimeout(chat?.rewrite);
    this.chats.delete(linkId);
    for (const id of [...this.moved.keys(), ...this.restored, ...this.stallChecks.keys(), ...this.speedChecks.keys(), ...this.asking]) if (id.startsWith(`${linkId}-`)) this.unwatch(id);
    return said;
  }

  /** The app stops: no chat's files are swept any more (`ChatFiles.stop`), nor what was said on the floor. */
  stop(): void {
    for (const chat of this.chats.values()) chat.files.stop();
    clearInterval(this.announcedSweeper);
    this.announcedSweeper = undefined;
  }

  /** Stops tracking whether a transfer is stuck, and the room an offer of it shows. */
  private unwatch(id: string): void {
    clearTimeout(this.stallChecks.get(id));
    this.stallChecks.delete(id);
    clearTimeout(this.speedChecks.get(id)?.timer);
    this.speedChecks.delete(id);
    this.moved.delete(id);
    this.restored.delete(id);
    this.asking.delete(id);
  }

  // ─── The host of each ChatFiles ─────────────────────────────────────────

  /**
   * Small files are taken as before; above 25 MiB, or past the contact's 500 MiB taken without asking, the
   * person decides. A file larger than the room this device has left is refused, and the sender told the room.
   */
  private async decide(linkId: string, file: FileInfo, again = false): Promise<OfferDecision> {
    // Counted from now, before anything is awaited: offers from other chats decided after this one see it.
    const held = { linkId, id: file.id, size: file.size, again };
    this.deciding.add(held);
    try {
      const decision = await this.weigh(linkId, file, again, held);
      // Taken: it counts until its record does (`stillComing`).
      if (decision !== "accept") this.deciding.delete(held);
      return decision;
    } catch (error) {
      this.deciding.delete(held);
      throw error;
    }
  }

  private async weigh(linkId: string, file: FileInfo, again: boolean, held: object): Promise<OfferDecision> {
    const used = this.deps.wireIds(linkId);
    // Said on the DHT floor first: its message is there, waiting for this offer.
    const said = this.chats.get(linkId)?.announced.has(file.id) ?? false;
    if (!used) return { refuse: "invalid" };
    // Before its id is judged: a deleted file's id stays in use for the rest of the run, and "invalid" read as a failure
    // with a Retry that never works on the sender's side (after a restart, the same offer was declined).
    if (this.deps.deleted(linkId, `peer_${file.id}`)) return { refuse: "declined" };
    // Offered again, the file is this chat's already (its id is in use by it); new, its id must be new.
    if (!again && !said && used.has(file.id)) return { refuse: "invalid" };
    if (!again && !said && await this.deps.messageExists?.(linkId, `peer_${file.id}`)) return { refuse: "invalid" };
    if (!again && !said && await this.deps.namesMine?.(linkId, file.id)) return { refuse: "invalid" };
    // An id a payment or request line takes: never a file's (`storeNewMessage`).
    if (!again && PAYMENT_LINE_ID.test(file.id)) return { refuse: "invalid" };
    const room = await (await fileBytes()).room().catch(() => null);
    if (room !== null && file.size > room) return { refuse: "no-room", room };
    // Beside what the files already taken still need: one that fits only without them is asked about.
    if (room !== null && file.size + this.stillComing(held, room) > room) return "ask";
    const taken = this.deps.receivedBytes(linkId) + this.autoTaken(linkId);
    return file.size <= FILE_LIMITS.askAboveBytes && taken + file.size <= FILE_LIMITS.autoAcceptBytesPerPeer ? "accept" : "ask";
  }

  /**
   * Bytes still to come of the files taken here (every chat's, not ended): the room they will take. Read from each
   * chat's unfinished files only: copying every record each chat ever had cost every offer ~10 ms at 100,000 files.
   * The offers decided before `own` count too, while still being decided or taken until their record is kept: each
   * counts only the ones before it, so of several that fit only one at a time the first is taken and the rest asked.
   * Of those, only what each will take without asking, once per file: one above 25 MiB, or past `room` beside the
   * ones before it, is asked about or refused, and held back a smaller offer that fits.
   * The group files this device fetches count first (`groups`, `FileDeskDeps.groupsComing`): they were asked for already.
   */
  private stillComing(own: object, room: number, groups = this.deps.groupsComing?.() ?? 0): number {
    let due = groups;
    // A blocked contact's files hold no room: they stay where they stand until the contact is unblocked (`blocked`).
    for (const [linkId, chat] of this.chats) if (!this.deps.blocked?.(linkId)) due += chat.files.stillToCome();
    const seen = new Set<string>();
    for (const held of this.deciding) {
      if (held === own) break;
      const chat = this.chats.get(held.linkId), record = chat?.files.get("in", held.id);
      const file = `${held.linkId}\n${held.id}`;
      // Kept now (taken again: under way again), it counts itself; its chat gone, it is not coming.
      if (!chat || (record && (!held.again || !transferEnded(record)))) this.deciding.delete(held);
      else if (held.size <= FILE_LIMITS.askAboveBytes && due + held.size <= room && !seen.has(file)) {
        seen.add(file);
        due += held.size;
      }
    }
    return due;
  }

  /**
   * Bytes still to come of the files the chats took here, and of the offers being taken (`stillComing`, every one, with
   * `room` left): what a group file is fetched beside (`GroupFileDesk`). The group files' own are not in it.
   */
  chatsComing(room: number): number {
    return this.stillComing({}, room, 0);
  }

  /**
   * The group files still coming changed (`FileDeskDeps.groupsComing`): one started or ended. The offers waiting show the
   * room left beside them again (`rooms`). Before, they were read again only for a 1:1 file, and an offer kept showing
   * the room a group file had taken since (or had given back).
   */
  comingChanged(): void {
    void this.rooms();
  }

  /** A taken offer's record is kept, under way: it counts itself from now (`stillComing`), even if forgotten later. */
  private counted(linkId: string, record: FileTransferRecord): void {
    if (record.direction !== "in" || transferEnded(record)) return;
    for (const held of this.deciding) if (held.linkId === linkId && held.id === record.id) this.deciding.delete(held);
  }

  /** files/3 files this contact sent that were taken without asking and are kept (or on their way). */
  autoTaken(linkId: string): number {
    const chat = this.chats.get(linkId);
    if (!chat) return 0;
    return chat.files.takenUnasked();
  }

  /** Where a received file is written: from what is durably there, cut back to that if more was written after. */
  private async openTarget(linkId: string, record: FileTransferRecord): Promise<IncomingTarget> {
    const chat = this.chat(linkId), id = chat.local.get(record.id);
    if (!id) throw new Error("No such file");
    // Its record is written first (a new offer's is on its way).
    await chat.saving;
    const stored = await fileStore.get(id);
    const bytes = (stored?.bytes && await fileBytesOf(stored.bytes)) || await fileBytes();
    const size = await bytes.size(id), have = size ?? 0;
    const offset = Math.min(have, record.confirmed);
    if (have > offset) await bytes.truncate(id, offset);
    // A file of no bytes gets no append: it is made here, so there is a file to check and to save. Every backend
    // but IndexedDB reads a file never written as missing, and its check said "arrived damaged".
    if (size === null && record.file.size === 0) await bytes.append(id, 0, new Uint8Array());
    // One a light backup left out, still under way then, comes again whole: it is no longer "not in this backup".
    if (stored && (stored.bytes !== bytes.kind || stored.leftOut)) await fileStore.patch(id, { bytes: bytes.kind, ...(stored.leftOut && { leftOut: false }) });
    const appender = new FileAppender(bytes, id, offset);
    return {
      offset,
      append: (chunk) => appender.append(chunk),
      flush: () => appender.flush(),
      verify: async (digest) => { await appender.close(); return (await bytes.digest(id)) === digest; },
      discard: async () => { await appender.close().catch(() => {}); await bytes.remove(id); },
    };
  }

  private async openSource(linkId: string, record: FileTransferRecord): Promise<OutgoingSource> {
    const id = outgoingFileId(linkId, record.id);
    const stored = await fileStore.get(id);
    if (!stored) throw new Error("The file is gone");
    return {
      read: (offset, length) => readStored(stored, offset, length),
      digest: async () => {
        if (stored.digest) return stored.digest;
        const digest = stored.blob ? await blobDigest(stored.blob) : await (await fileBytesOf(stored.bytes!))!.digest(id);
        await fileStore.patch(id, { digest });
        return digest;
      },
    };
  }

  private changed(linkId: string, record: FileTransferRecord, transferred: number, progress: boolean): void {
    const chat = this.chat(linkId);
    const said = record.direction === "in" ? chat.announced.get(record.id) : undefined;
    if (said) {
      // The offer of a file said on the floor: it takes over the bubble that waited for it, in its place. What the
      // offer says is what the file is.
      chat.announced.delete(record.id);
      this.deps.wireIds(linkId)?.add(record.id);
      const { file } = record, id = said.local;
      const message: MessageFile = { id, name: file.name, size: file.size, mime: file.mime, ...(file.voice && { voice: file.voice }), ...(file.video && { video: file.video }), ...(file.image && { image: file.image }) };
      chat.saving = chat.saving.then(async () => {
        await fileStore.put({ id, linkId, direction: "in", wireId: record.id, createdAt: Date.now(), bytes: (await fileBytes()).kind,
          metadata: { name: file.name, size: file.size, mime: file.mime, timestamp: file.timestamp, voice: file.voice, video: file.video, image: file.image }, wire3: record });
        await this.deps.patchMessage?.(linkId, `peer_${record.id}`, (current) => current.sender !== "peer" || current.file?.id !== id ? null
          : { file: message, text: fileMessageText(message), via: "datalink", details: { ...current.details, wire: fileWire("files/3", file.size) } });
        // Deleted for everyone by its sender meanwhile: the removal took the bubble before this record was written.
        if (this.deps.deleted(linkId, `peer_${record.id}`)) this.deletedMeanwhile(linkId, id);
      }).catch((error) => this.unkept(linkId, chat, record.id, id, error, said));
    }
    if (record.direction === "in" && !chat.local.has(record.id)) {
      // A new offer: its file and its message, then its record.
      const id = `${linkId}-in-${toBase64Url(randomBytes(12))}`;
      link(chat, record.id, id);
      this.deps.wireIds(linkId)?.add(record.id);
      const { file } = record;
      const message: MessageFile = { id, name: file.name, size: file.size, mime: file.mime, ...(file.voice && { voice: file.voice }), ...(file.video && { video: file.video }), ...(file.image && { image: file.image }) };
      // Where its offer came, with the time its sender says kept beside it; without a place taken, where it is stored.
      const place = chat.places.get(record.id), sentAt = claimedTime(file.timestamp);
      chat.places.delete(record.id);
      chat.saving = chat.saving.then(async () => {
        await fileStore.put({ id, linkId, direction: "in", wireId: record.id, createdAt: Date.now(), bytes: (await fileBytes()).kind,
          metadata: { name: file.name, size: file.size, mime: file.mime, timestamp: file.timestamp, voice: file.voice, video: file.video, image: file.image }, wire3: record });
        await this.deps.storeMessage({ linkId, id: `peer_${record.id}`, text: fileMessageText(message), sender: "peer", via: "datalink", file: message,
          ...(place !== undefined && sentAt !== undefined ? { timestamp: place, sentAt } : { timestamp: file.timestamp }),
          ...(file.reply && { replyTo: receivedPairedReply(file.reply) }), ...(file.forwarded && { forwarded: file.forwarded }),
          details: { wire: fileWire("files/3", file.size) } });
        // Deleted for everyone by its sender meanwhile: the removal found no row to take, and the row was refused. The
        // file kept no message to show or delete it, and arrived whole for good: it ends on both sides, and goes.
        if (this.deps.deleted(linkId, `peer_${record.id}`)) this.deletedMeanwhile(linkId, id);
      }).catch((error) => this.unkept(linkId, chat, record.id, id, error));
    }
    const offered = record.direction === "in" && !this.deps.transfers.has(chat.local.get(record.id)!);
    this.show(linkId, chat, record, transferred, progress);
    // The app has a new file's transfer before its message: a file shown with neither a transfer nor its bytes reads
    // as gone, and one that arrived within `changed`'s wait (250 ms behind another's progress) said "No longer available".
    if (offered) this.deps.flush?.(linkId);
    const id = record.direction === "out" ? outgoingFileId(linkId, record.id) : chat.local.get(record.id)!;
    const now = elapsed(), last = chat.lastSaved.get(id) ?? -Infinity;
    if (!progress || now - last >= SAVE_EVERY_MS) this.save(chat, id, record);
    else {
      // Held back: the newest is written once the 2 s are up. Only the first ack of each 2 s was, so a cut and a
      // restart within them showed the progress of before (the whole stretch since a resume, on a fast link).
      const held = chat.unsaved.get(id);
      if (held) held.record = record;
      else {
        const timer = setTimeout(() => { const newest = chat.unsaved.get(id); if (newest) this.save(chat, id, newest.record); }, last + SAVE_EVERY_MS - now);
        // A headless app (the CLI) is not kept running for it.
        (timer as { unref?: () => void }).unref?.();
        chat.unsaved.set(id, { record, timer });
      }
    }
    if (record.state === "done" && record.direction === "in") this.deps.wireIds(linkId)?.add(record.id);
    // Its view (`transfers`) and its chat's are all that change, at every step (queued, asked, taken, paused, ended), not
    // only its progress: each step built every chat's and group's view, four times for each small file sent.
    if (this.deps.changedIn) this.deps.changedIn(linkId, progress ? 250 : 50);
    else this.deps.changed(progress ? 250 : 50);
  }

  /**
   * A new offer whose record or message could not be stored: refused (no room, or `invalid` for any other cause), not
   * taken and said done with no message for it here. What was written of it goes, so the sender's Retry is a new offer.
   * One said on the floor gets its bubble back, saying it was refused, and waits for the offer again.
   */
  private unkept(linkId: string, chat: Chat, wireId: string, id: string, error: unknown, said?: { local: string; at: number }): void {
    if (said) chat.announced.set(wireId, said);
    else {
      unlink(chat, wireId);
      this.deps.wireIds(linkId)?.delete(wireId);
      this.deps.transfers.delete(id);
      clearTimeout(chat.unsaved.get(id)?.timer);
      chat.unsaved.delete(id);
      chat.refused.delete(id);
      chat.lastSaved.delete(id);
      this.speeds.delete(id);
      this.underway.delete(id);
      this.unwatch(id);
      chat.saving = chat.saving.then(() => fileStore.delete(id)).catch(() => {});
    }
    // Refused, a file said on the floor ends its bubble (`refusedHere`).
    chat.files.refuse(wireId, (error as { name?: unknown } | null)?.name === "QuotaExceededError" ? "no-room" : "invalid");
    this.deps.changed();
  }

  /** An offer whose message was deleted before its row was kept: forgotten as a deleted message's file is. */
  private deletedMeanwhile(linkId: string, id: string): void {
    this.forget(linkId, id);
    this.deps.transfers.delete(id);
    const chat = this.chats.get(linkId);
    if (chat) chat.saving = chat.saving.then(() => removeStored(id)).catch(() => {});
    this.deps.changed();
  }

  /**
   * Writes a transfer's record and the view of it, after the chat's writes before it; what was held back goes with it.
   * One the database refuses (a full disk) is kept and written again, with the chat's next write and every few seconds,
   * until it goes: dropped, a received file that failed for want of room read "under way" after a restart, then
   * "Cancelled by the sender".
   */
  private save(chat: Chat, id: string, record: FileTransferRecord): void {
    const held = chat.unsaved.get(id);
    if (held) { clearTimeout(held.timer); chat.unsaved.delete(id); }
    // Ended: no more progress to space out.
    if (transferEnded(record)) chat.lastSaved.delete(id); else chat.lastSaved.set(id, elapsed());
    const transfer = this.deps.transfers.get(id);
    const change: FileStateFields = { wire3: record, ...(transfer && { transfer: { state: transfer.state, transferred: transfer.transferred, size: transfer.size, error: transfer.error } }) };
    chat.saving = chat.saving.then(() => {
      // Newer than one refused before: it goes last, in its place.
      chat.refused.delete(id);
      chat.refused.set(id, change);
      return this.writeRefused(chat);
    }).catch(() => this.rewriteLater(chat));
  }

  /** Writes what is waiting in `refused`, oldest first; it stops at the first the database refuses. */
  private async writeRefused(chat: Chat): Promise<void> {
    for (const [id, change] of [...chat.refused]) {
      await fileStore.patch(id, change);
      chat.refused.delete(id);
    }
  }

  private rewriteLater(chat: Chat): void {
    if (chat.rewrite || !chat.refused.size) return;
    chat.rewrite = setTimeout(() => {
      chat.rewrite = undefined;
      chat.saving = chat.saving.then(() => this.writeRefused(chat)).catch(() => this.rewriteLater(chat));
    }, REWRITE_AFTER_MS);
    // A headless app (the CLI) is not kept running for it.
    (chat.rewrite as { unref?: () => void }).unref?.();
  }

  private show(linkId: string, chat: Chat, record: FileTransferRecord, transferred: number, progress = false): void {
    const id = record.direction === "out" ? outgoingFileId(linkId, record.id) : chat.local.get(record.id);
    if (!id) return;
    const view = this.view(linkId, chat, record, transferred, this.stalled(linkId, id, record, progress));
    if (view.state === "transferring" && !view.stage) {
      const now = elapsed(), last = this.speeds.get(id);
      // Its first sample counts from bytes that moved: a show while it waits (the stall check, a session saying where it
      // stands) would make that sample span the quiet time, "6.7 kB/s · ~4 h left" on a 200 kB/s link.
      if (!last) { if (progress) this.speeds.set(id, { bytes: transferred, at: now, rate: 0, moved: now }); }
      else {
        if (progress) {
          const gap = now - last.moved, close = (last.close ?? 0) + gap;
          // Longer than any window, it is a quiet spell (one confirm, then a stall), not the file's pace: it starts over.
          if (gap > FILE_LIMITS.stallMs / 2) { delete last.gap; last.close = 0; }
          else if (gap >= MOVE_GAP_MIN_MS) moveGap(last, gap);
          else if (close >= MOVE_GAP_MIN_MS) moveGap(last, close);
          else last.close = close;
          last.moved = now;
        }
        if (now - last.at >= 500) {
          const rate = Math.max(0, (transferred - last.bytes) * 1000 / (now - last.at));
          this.speeds.set(id, { ...last, bytes: transferred, at: now, rate: last.rate ? last.rate * 0.6 + rate * 0.4 : rate });
        }
      }
      const speed = this.speeds.get(id), movedAt = this.moved.get(id)?.at ?? now;
      // Gone quiet: no speed, and the next one is taken afresh once the bytes move again.
      if (speed?.rate && now - movedAt >= speedQuietMs(speed)) this.speeds.delete(id);
      else if (speed?.rate) { view.rate = speed.rate; this.checkSpeed(linkId, id, movedAt + speedQuietMs(speed) - now); }
    } else this.speeds.delete(id);
    if (view.stage === "asking" && record.direction === "in") { this.asking.add(id); view.room = this.deps.transfers.get(id)?.room; void this.rooms(); }
    // Taken, asked about or not (first seen under way): the offers still waiting show the room it will use.
    else if ((this.asking.delete(id) || (record.direction === "in" && !this.underway.has(id))) && !transferEnded(record)) void this.rooms();
    // One that ended before this run (a session opening reports one not reported yet, `unreported`) gets no view back
    // (`restore`).
    if (!transferEnded(record) || this.underway.has(id) || this.deps.transfers.has(id)) {
      this.deps.transfers.set(id, view);
      if (transferEnded(record)) this.finished(id, record.state === "done" ? this.done : this.unfinished);
    }
    // Ended, then going again (sent again, taken again): its next end is reported too.
    if (!transferEnded(record)) { this.underway.add(id); this.ended.delete(id); }
    else if (!this.ended.has(id)) {
      this.ended.add(id);
      this.deps.settled?.(linkId, id, record, this.underway.delete(id));
      // A received file ended (whole, or dropped): the offers waiting show the room it leaves.
      if (record.direction === "in") void this.rooms();
      // A sent one cancelled or declined is never sent again (`offer`, `ChatFiles.resend`): its staged copy goes, as a
      // received one's part does. Kept, 7 cancelled big files held 3.5 GB of the sender's disk for good. Its record stays.
      else if (record.state === "cancelled" || record.state === "declined") this.dropStaged(chat, id);
    }
  }

  /** The bytes a sent file was staged in, after the chat's writes before; a small one kept whole in its record stays. */
  private dropStaged(chat: Chat, id: string): void {
    chat.saving = chat.saving.then(async () => {
      const stored = await fileStore.get(id);
      if (stored?.bytes) await (await fileBytesOf(stored.bytes))?.remove(id);
    }).catch(() => {});
  }

  /**
   * Whether a transfer is stuck (`transferStalled`): not moved for `FILE_LIMITS.stallMs`, or not since the app started.
   * Only bytes moving count (`progress`: confirmed by the receiver, stored here), not a session saying again where it
   * stands. A stall is nothing happening, so a timer looks again when it would be one.
   *
   * Time it waits on a person (an offer not answered yet, a pause), or for its turn to be offered, is not time stuck:
   * its quiet spell starts when it goes on. Before, a file accepted after its offer waited a minute read as stuck at
   * once, "Ask again" beside it, for as long as it waited its turn behind other files.
   */
  private stalled(linkId: string, id: string, record: FileTransferRecord, progress: boolean): boolean {
    if (transferEnded(record)) { this.unwatch(id); return false; }
    const now = elapsed();
    // Connected and queued, it waits its turn: sent, behind the contact's limit (`ChatFiles.offerIfRoom`); received,
    // behind the files arriving here (`ChatFiles.startIncoming`). "Send again" or "Ask again" could not move it sooner.
    // Not connected, it waits for a session, which either may knock for.
    const turn = record.state === "queued" && !!this.chats.get(linkId)?.files.live;
    const waiting = record.state === "asking" || record.state === "paused" || turn;
    if (progress || waiting || !this.moved.has(id) || this.moved.get(id)!.waiting) this.moved.set(id, { at: now, ...(waiting && { waiting }) });
    if (progress || waiting) this.restored.delete(id);
    const movedAt = this.moved.get(id)!.at;
    const stalled = !turn && transferStalled(record, movedAt, this.restored.has(id), now);
    // Only what can be stuck is looked at again (not an offer waiting for an answer, a pause, nor a file waiting its turn).
    if (!stalled && !turn && !this.stallChecks.has(id) && transferStalled(record, 0, true, now)) {
      const check = setTimeout(() => {
        this.stallChecks.delete(id);
        const chat = this.chats.get(linkId), wireId = record.id;
        const current = chat?.files.get(record.direction, wireId);
        if (!chat || !current) return;
        const before = this.deps.transfers.get(id)?.stalled;
        this.show(linkId, chat, current, chat.files.transferred(record.direction, wireId));
        if (this.deps.transfers.get(id)?.stalled !== before) this.deps.changed();
      }, Math.max(1_000, movedAt + FILE_LIMITS.stallMs - now));
      // A headless app (the CLI) is not kept running for it.
      (check as { unref?: () => void }).unref?.();
      this.stallChecks.set(id, check);
    }
    return stalled;
  }
  /** Takes a transfer's speed off once it went quiet: nothing else shows it again while its bytes do not move. */
  private checkSpeed(linkId: string, id: string, ms: number): void {
    // One armed for a slower speed is brought forward: a file that sped up to MB/s and then stopped kept its speed until
    // the check a slow start had armed (over 8 min at 1 kB/s).
    const due = elapsed() + Math.max(500, ms), armed = this.speedChecks.get(id);
    if (armed && armed.due <= due + 500) return;
    clearTimeout(armed?.timer);
    const check = setTimeout(() => {
      this.speedChecks.delete(id);
      const view = this.deps.transfers.get(id), speed = this.speeds.get(id), movedAt = this.moved.get(id)?.at;
      if (!view?.rate || !speed?.rate || movedAt === undefined) return;
      const left = movedAt + speedQuietMs(speed) - elapsed();
      if (left > 0) return this.checkSpeed(linkId, id, left);
      this.speeds.delete(id);
      const quiet = { ...view };
      delete quiet.rate;
      this.deps.transfers.set(id, quiet);
      if (this.deps.changedIn) this.deps.changedIn(linkId);
      else this.deps.changed();
    }, due - elapsed());
    // A headless app (the CLI) is not kept running for it.
    (check as { unref?: () => void }).unref?.();
    this.speedChecks.set(id, { timer: check, due });
  }
  /** Transfers already reported as ended, by local id. */
  private readonly ended = new Set<string>();
  /** Transfers seen under way in this run, until they end. */
  private readonly underway = new Set<string>();
  /** The views of the transfers that finished last in this run, oldest first (`finished`). */
  private readonly done = new Set<string>();
  /** The same for the ones that ended failed, declined or cancelled (`finished`). */
  private readonly unfinished = new Set<string>();

  /**
   * A transfer ended: its view stays for the next states (its bubble, the CLI's `file.done` or `file.failed`), then
   * leaves them once newer ones ended the same way (`ENDED_VIEWS_KEPT` each). A file with no transfer reads as
   * finished, or as its record says it ended (`endedFileTransfer`); a view kept for each would go into every state the
   * engine builds, so each would cost more with every file the chat had in this run.
   */
  private finished(id: string, kept: Set<string>): void {
    kept.delete(id);
    kept.add(id);
    for (const oldest of kept) {
      if (kept.size <= ENDED_VIEWS_KEPT) break;
      kept.delete(oldest);
      // Gone already (its message deleted), going again, or ended the other way since: not this one's to drop.
      const view = this.deps.transfers.get(oldest);
      if (view && view.state === (kept === this.done ? "done" : "failed")) this.deps.transfers.delete(oldest);
    }
  }

  /** The free space being read for `rooms`, while it is. */
  private freeRead?: Promise<number | null>;

  /**
   * The room the offers waiting for the person are decided against, shown with them: the free space (`known` when an
   * Accept read it) less what the files taken here still need (`stillComing`), as Accept counts it. Read again when one
   * is shown, when one is taken, when another received file ends, when a group file starts or ends (`comingChanged`),
   * and when an Accept found less; once for all of them.
   * Before, the free space alone: an offer that fit it read as fitting, and Accept refused it for the file still coming.
   */
  private async rooms(known?: number | null): Promise<void> {
    if (!this.asking.size) return;
    // One read for a burst (a session's files shown again as it opens): the calls made meanwhile share it.
    const free = known !== undefined ? known : await (this.freeRead ??= fileBytes().then((bytes) => bytes.room()).catch(() => null)
      .finally(() => { this.freeRead = undefined; }));
    const room = free === null ? null : Math.max(0, free - this.stillComing({}, free));
    let shown = false;
    for (const id of this.asking) {
      const current = this.deps.transfers.get(id);
      if (current?.stage !== "asking" || current.room === room) continue;
      this.deps.transfers.set(id, { ...current, room });
      shown = true;
    }
    if (shown) this.deps.changed();
  }

  private view(linkId: string, chat: Chat, record: FileTransferRecord, transferred: number, stalled = false, blocked = this.deps.blocked?.(linkId)): FileTransferView {
    const base = { transferred, size: record.file.size, direction: record.direction, ...(stalled && { stalled: true }) };
    if (record.state === "done") return { ...base, state: "done", transferred: record.file.size };
    // Failed, declined or cancelled (never stalled, all it moved confirmed): as its record alone says, once this has gone.
    if (transferEnded(record)) return endedTransfer(record)!;
    // Still coming from a contact blocked here: held where it stands, with nothing to ask again (`refuseBlocked`). One
    // whose bytes are all here is only checked, and ends here.
    if (record.direction === "in" && record.state !== "verifying" && blocked) {
      return { transferred, size: record.file.size, direction: "in", state: "transferring", stage: "paused", blocked: true };
    }
    const live = chat.files.live;
    if (record.state === "asking") return { ...base, state: "transferring", stage: record.waitingFor === "busy" ? "queued" : "asking" };
    if (record.state === "paused") return { ...base, state: "transferring", stage: "paused", pausedBy: record.pausedBy };
    if (!live) return { ...base, state: "transferring", stage: "waiting" };
    // Received: in line behind other files here. Sent: not offered yet, it waits for room in the contact's limit.
    if (record.state === "queued") return { ...base, state: "transferring", stage: "queued", ...(record.direction === "out" && { unoffered: true }) };
    if (record.state === "verifying") return { ...base, state: "transferring", stage: "verifying" };
    return { ...base, state: "transferring" };
  }
}
