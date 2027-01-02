import { appendFileSync, closeSync, existsSync, fstatSync, ftruncateSync, openSync, readFileSync, readSync, renameSync, rmSync, statSync, truncateSync, writeFileSync, writeSync } from "node:fs";
import { IDENTITY_MAX_RECEIVED, type AppFrameEvent } from "@ghostly/core";
import type { EngineClientSink } from "@ghostly/browser/engine/server";
import type { EngineEvent, RpcResponse } from "@ghostly/browser/shared/rpc";
import type { StoredFile } from "@ghostly/browser/shared/idb";
import { paymentRefusal } from "@ghostly/browser/shared/refusals";
import { endedFileTransfer } from "@ghostly/browser/shared/storedFiles";
import type { EngineState, EscrowSummaryView, FileTransferView, GroupP2PCallSignalIn, GroupView, LinkView, PinView, StoredMessage } from "@ghostly/browser/shared/types";
import { transferFailure } from "./errors";
import { chatJson, chatMessageJson, groupJson, groupMessageJson, groupPayTwins, type MessageJson } from "./views";
import { openBlob, sealBlob } from "./runtime/messageStoreSeal";
import { paymentGroupOf, paymentJson } from "./wallets";

/**
 * The event stream (WISP 1100 § Event stream): what happened, derived from the engine's own events, one JSON object
 * each, with a `seq` that grows across restarts and an `id` stable for the fact it reports.
 */
export interface GhostlyEvent { seq: number; id: string; type: string; at: number; [field: string]: unknown }

/** Events the journal keeps for `listen --since`. */
export const JOURNAL_KEEP = 10_000;
/**
 * Seqs reserved ahead in `<journal>.reserved` (`EventHub.reserve`): a new reservation is written when fewer than half
 * of them are left, so the mark is rewritten once per 128 events, and a full disk that refuses it still leaves 128.
 */
export const SEQS_RESERVED = 256;
/** Bytes the journal keeps at most: a contact's long texts never make it too large to read. */
export const JOURNAL_KEEP_BYTES = 16 * 1024 * 1024;
/** A journal past this is trimmed, and only this much of its end is ever read. */
export const JOURNAL_MAX_BYTES = 2 * JOURNAL_KEEP_BYTES;
/**
 * Up to this many ids removed at once, the journal's bytes are searched for each (`forget`); more are matched against
 * each line once, read whole: 2,000 ids searched line by line held a daemon 12 s on a journal of 10,000 events.
 */
const FORGET_SEARCHED_IDS = 16;
const SEEN_DB = "ghostly-cli";
const SEEN = "seen";

/**
 * How long the seen set keeps the note of a settled message after its last activity (its arrival, its edit, a reaction),
 * each as this device's clock has it: older notes are dropped, and a message that came here longer ago with no note is
 * no news. A daemon kept a note per
 * message of its whole history in memory, for as long as it ran.
 */
export const SEEN_KEEP_MS = 30 * 86_400_000;
/** How often a daemon drops the notes that passed `SEEN_KEEP_MS`. */
const SWEEP_EVERY_MS = 6 * 3_600_000;

/** How long a `file.*` event waits for the message that carries its file. */
export const FILE_MESSAGE_WAIT_MS = 2_000;

/**
 * The notice an app sends when a chat first goes live (apps/ui/src/hooks/useChat.ts): shown as a line, not a message.
 * The contact's only on the row the engine took as their joined line (`StoredMessage.joinLine`).
 */
export const JOIN_NOTICE = /^👋 (?:(.+) )?joined$/;

type Listener = (event: GhostlyEvent) => void;
type Seen = Map<string, Map<string, string>>;

interface ChatShape { stage: string | null; live: boolean; transport: string | null; name: string | null; typing: boolean; typingKind: string; typingStatus: string | null; pin: PinView | null; peer: string | null; peerStatus: string }
/** A contact's proof as `identity.received` and `identity.status` tell it. */
interface ReceivedJson { id: string; provider: string; subject: string; status: string; verified: unknown; error: string | null }
interface GroupShape { status: string | null; members: string[]; typing: Record<string, { kind: string; status?: string }>; pin: PinView | null }

/**
 * Turns the engine's events into the stream, keeps the journal, and remembers which messages it already reported
 * (a store of its own in the profile's IndexedDB): after a restart, only what is new is reported, and a first
 * start reports nothing of the history that was already there.
 */
export class EventHub {
  private seq = 0;
  /**
   * The last seq the journal dropped (a trim, a journal set aside), kept in `<journal>.dropped`: a replay from before it
   * starts with `events.gap`. What the person removed (`forget`) leaves holes after it, which are none.
   */
  private dropped = 0;
  /** Whether `<journal>.dropped` is written: before `forget` first takes a journal's first events, it must be. */
  private marked = false;
  /** Whether `dropped` is ahead of `<journal>.dropped` (a full disk refused it): the next event's write tries it again. */
  private markOwed = false;
  /**
   * The highest seq `<journal>.reserved` holds: no event is told a seq past it before the mark says so, and a start
   * numbers on from it. A full disk can take an event and its `.dropped` mark both, after it was told; the next start
   * then never gives its seq again, and a replay across it says `events.gap`. A stop gives back what it did not use.
   */
  private reserved = 0;
  /** Typing changes told this run: a change's id carries it, as it takes no seq of its own (`emitLive`). */
  private typingChanges = 0;
  /** A contact's status and presence changes told this run, for their ids as typing's (`emitLive`). */
  private statusChanges = 0;
  private journalLines = 0;
  private journalBytes = 0;
  /**
   * Where the journal first names each chat, group and message (`namedIn`), by the hash of the id as written
   * (`hashOfId`; two ids that share one only read more), so `forget` reads it from there on: each deletion read the
   * whole journal (up to 32 MiB) from disk and searched it, a contact's delete for everyone included. Built from the
   * journal at the first `forget`, kept by `emit`; null again once lines move (a trim, a rewrite).
   */
  private firstNamed: Map<number, number> | null = null;
  /** The journal's size `firstNamed` covers: another size (a write it did not see) builds it again. */
  private namedSize = 0;
  /** Where the first line that cannot be read is, which `forget` reads from too: it may name what is removed. */
  private unreadableAt = Infinity;
  private readonly listeners = new Set<Listener>();
  private readonly stateListeners = new Set<(state: EngineState) => void>();
  private readonly callListeners = new Set<(chat: string, signal: string) => void>();
  private readonly groupCallListeners = new Set<(group: string, signal: GroupP2PCallSignalIn) => void>();
  private readonly appListeners = new Set<(chat: string, frame: AppFrameEvent) => void>();
  private seen: Seen = new Map();
  private firstRun = false;
  private chats = new Map<string, ChatShape>();
  /** The chats a live session carried at some state of this run, gone down since or not (`wasLive`). */
  private liveThisRun = new Set<string>();
  private groups = new Map<string, GroupShape>();
  private payments = new Map<string, string>();
  private escrows = new Map<string, { state: string; confirmations: number; activeProposalId: string; settlementTxid: string }>();
  private transfers = new Map<string, string>();
  /** Each chat's proofs from the contact, by id, as the last event told them: those in its list, and those that left it. */
  private received = new Map<string, { shown: Map<string, ReceivedJson>; gone: Map<string, ReceivedJson> }>();
  /** File id to the message that carries it, for `file.*` events. */
  private fileMessages = new Map<string, string>();
  /** `file.*` events whose message was not seen yet: they wait for it a moment (the engine stores it right after). */
  private pendingFiles = new Map<string, { timer: ReturnType<typeof setTimeout>; emits: ((messageId: string | null) => void)[] }>();
  private baselined = false;
  /** Whether the chats and groups are known (`perChat`, `baseline`): a change to them is an event from then on. */
  private stateKnown = false;
  /**
   * How a chat or group is caught up when its history's first event comes (`perChat`): until then its notes are not
   * read. Null when the baseline took them all.
   */
  private chatReads: ChatReads | null = null;
  /** Chats and groups caught up (`perChat`): their events are handled as they come. */
  private caught = new Set<string>();
  /** Chats and groups being caught up, and the events of their histories that wait for it, in order. */
  private behind = new Map<string, (EngineEvent | RpcResponse)[]>();
  private catchingUp = new Set<Promise<void>>();
  /** Chats and groups whose history the baseline did not read whole, and how to read their file rows: until a file event needs them. */
  private unread = new Map<string, (chat: string) => Promise<readonly StoredMessage[]>>();
  /**
   * Whether the seen set notes mentions (`+m`): false on a set written before it did, whose mentions were reported with
   * their `group.message` already. Its first baseline then notes them without a `group.mentioned` each.
   */
  private mentionsNoted = true;
  /** Whether the notes carry their time (`@…`): false on a set written before they did, until a whole read stamps them. */
  private agesNoted = true;
  private sweeper: ReturnType<typeof setInterval> | null = null;
  private db!: IDBDatabase;
  state: EngineState | null = null;

  /**
   * `seenDb`: the IndexedDB database of the seen set (tests give each hub its own). `sealKey`: on a sealed profile, the
   * key each journal line is sealed under (`lineOf`), so no text, name or file name of the history is on disk in the clear.
   */
  constructor(private readonly journalPath: string, private readonly now: () => number = Date.now, private readonly seenDb = SEEN_DB, private readonly sealKey: Buffer | null = null) {}

  /**
   * An event as its journal line has it. Sealed, the line keeps in the clear only its seq and the ids `namedIn` reads,
   * where `journalAfter` and `forget` look for them in the bytes, and the whole event sealed beside them.
   */
  private lineOf(event: GhostlyEvent): string {
    if (!this.sealKey) return JSON.stringify(event);
    const ids = (value: Record<string, unknown>) => Object.fromEntries(Object.entries(value).filter(([, id]) => typeof id === "string"));
    const message = event.message as { id?: unknown; replyTo?: { id?: unknown } } | undefined;
    const quoted = ids({ id: message?.replyTo?.id }), named = { ...ids({ id: message?.id }), ...(quoted.id ? { replyTo: quoted } : {}) };
    const sealed = sealBlob(this.sealKey, SEALED_LINE + event.seq, Buffer.from(JSON.stringify(event)));
    return JSON.stringify({
      seq: event.seq, ...ids({ chat: event.chat, group: event.group, messageId: event.messageId, replyId: event.replyId }),
      ...(Object.keys(named).length ? { message: named } : {}), sealed: sealed.toString("base64"),
    });
  }

  /** The event a journal line holds (`lineOf`); throws on one that cannot be read, or opened. */
  private eventOf(line: string): GhostlyEvent {
    const read = JSON.parse(line) as GhostlyEvent;
    if (typeof read.sealed !== "string") return read;
    if (!this.sealKey) throw new Error("A sealed event needs the profile's passphrase");
    return JSON.parse(openBlob(this.sealKey, SEALED_LINE + read.seq, Buffer.from(read.sealed, "base64"), "A sealed event could not be opened").toString("utf8")) as GhostlyEvent;
  }

  /**
   * A journal written in the clear before its profile was sealed: sealed line by line, once (its first event says it).
   * A line that cannot be read stays as it is.
   */
  private sealJournal(): void {
    const lines = journalTail(this.journalPath).lines.map((line) => {
      try { return this.lineOf(this.eventOf(line)); } catch { return line; }
    });
    const written = Buffer.from(lines.length ? lines.join("\n") + "\n" : "");
    writeFileSync(this.journalPath + ".tmp", written, { mode: 0o600 });
    renameSync(this.journalPath + ".tmp", this.journalPath);
    this.journalLines = lines.length;
    this.journalBytes = written.length;
  }

  /**
   * Loads the journal's last seq and the seen set; call before `sink` is attached. `seen: false`: the seen set is read
   * later, whole (`loadSeen`) or as each chat needs it (`loadOwnNotes`, `perChat`).
   */
  async open({ seen = true }: { seen?: boolean } = {}): Promise<void> {
    // A journal that cannot be read never keeps the profile from opening: it is set aside and a new one begins.
    const reserved = readDropped(this.journalPath + ".reserved") ?? 0;
    try {
      const dropped = readDropped(this.journalPath + ".dropped");
      if (existsSync(this.journalPath)) {
        const { seq, first, sealed, lines, size, tail } = journalEnd(this.journalPath);
        this.journalLines = lines;
        this.journalBytes = size;
        this.seq = seq;
        // No mark (the journal never lost its first events since it had one, or it is from before marks): what is
        // missing before its first event counts as dropped.
        this.dropped = dropped ?? (first === undefined ? seq : first - 1);
        this.marked = dropped !== undefined;
        // A last line with no newline (a power cut mid-write): the next event must not be appended to it. A whole event
        // is ended; a cut one goes, and its seq, told to listeners before the cut, is not given again: a replay past it
        // says `events.gap`.
        let ended = false;
        if (tail?.whole) try { appendFileSync(this.journalPath, "\n"); this.journalBytes++; ended = true; } catch { /* cut instead */ }
        if (tail && !ended) {
          truncateSync(this.journalPath, tail.at);
          this.journalLines--;
          this.journalBytes = tail.at;
          const lost = tail.whole ? seq : tail.seq !== undefined && tail.seq > seq ? tail.seq : undefined;
          if (lost !== undefined) { this.seq = lost; this.markDropped(Math.max(this.dropped, lost)); }
        }
        if (this.journalBytes > JOURNAL_MAX_BYTES || this.journalLines > JOURNAL_KEEP * 2) this.trimJournal();
        if (this.sealKey && first !== undefined && !sealed) this.sealJournal();
      } else if (dropped !== undefined) rmSync(this.journalPath + ".dropped", { force: true });
    } catch (error) {
      process.stderr.write(`ghostly: the event journal could not be read, a new one begins: ${error instanceof Error ? error.message : String(error)}\n`);
      try { renameSync(this.journalPath, this.journalPath + ".unreadable"); } catch { /* best effort */ }
      this.journalLines = 0;
      this.journalBytes = 0;
      this.markDropped(this.seq);
    }
    // Seqs the last run reserved and did not give back (a crash, or a stop that could not write): some may have been told
    // with no line here. None is given again, and a replay across them says `events.gap`.
    this.reserved = reserved;
    if (reserved > this.seq) {
      this.seq = reserved;
      this.markDropped(Math.max(this.dropped, reserved));
    }
    if (seen) await this.loadSeen();
  }

  /** Reads the whole seen set (`open` with `seen: false`); call before `baseline`. */
  async loadSeen(): Promise<void> {
    await this.openSeen();
    await this.readNotes();
  }

  /**
   * Reads only the seen set's own notes (its marks, the transfers under way, what this side said once), for `perChat`:
   * true when that can catch the chats up one by one. Not on a first run, nor on a set without its marks, which the
   * baseline reads whole once (`loadSeen`).
   */
  async loadOwnNotes(): Promise<boolean> {
    await this.openSeen();
    // Keys are [chat, id]: [x] sorts before [x, any id], and [x, []] after it (an array after every string).
    await this.readNotes(IDBKeyRange.bound([FORMAT], [FORMAT, []]));
    await this.readNotes(IDBKeyRange.bound([UNDERWAY], [UNDERWAY, []]));
    await this.readNotes(IDBKeyRange.bound(["said:"], ["said;"], false, true));
    return !this.firstRun && this.mentionsNoted && this.agesNoted;
  }

  private async openSeen(): Promise<void> {
    this.db ??= await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(this.seenDb, 1);
      request.onupgradeneeded = () => { request.result.createObjectStore(SEEN); this.firstRun = true; };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  }

  /** The notes in `range` (all with none) into memory. */
  private async readNotes(range?: IDBKeyRange): Promise<void> {
    // Two requests for the whole range, never a cursor: a cursor costs one tree search per row on Node's IndexedDB.
    const store = this.db.transaction(SEEN).objectStore(SEEN);
    const all = <T>(request: IDBRequest<T[]>) => new Promise<T[]>((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const [keys, values] = await Promise.all([all(store.getAllKeys(range)), all(store.getAll(range) as IDBRequest<string[]>)]);
    for (let i = 0; i < keys.length; i++) {
      const [chat, id] = keys[i] as [string, string];
      this.seenOf(chat).set(id, values[i]);
    }
    this.mentionsNoted = this.firstRun || this.seen.get(FORMAT)?.get(MENTIONS_NOTED) === "yes";
    this.agesNoted = this.firstRun || this.seen.get(FORMAT)?.get(AGES_NOTED) === "yes";
  }

  /** The sink the engine server posts to. */
  readonly sink: EngineClientSink = {
    post: (message: EngineEvent | RpcResponse) => {
      try { this.handle(message); } catch (error) { process.stderr.write(`ghostly: event error: ${error instanceof Error ? error.stack : String(error)}\n`); }
    },
  };

  /**
   * The engine as it is at start, before the sink is attached: chats and groups are known without events; messages
   * missing from the seen set are news (they came while no process derived events, a crash), except on a first
   * run, which only learns the history that was already there.
   */
  baseline(state: EngineState, histories: Map<string, readonly StoredMessage[]>, rest?: { newest: Map<string, readonly StoredMessage[]>; files: (chat: string) => Promise<readonly StoredMessage[]> }): void {
    this.stateChanged(state);
    this.stateKnown = true;
    this.unsayGone();
    for (const [chat, messages] of histories) this.messages(chat, messages);
    // `rest.newest`: chats and groups in step (`inStep`), only their newest messages read. Nothing in them is news;
    // a file of an older message is looked up when an event needs it (`rest.files` reads the history's file rows then:
    // the whole history, read for a contact's first file of each run, was the read the newest spare a start).
    for (const [chat, messages] of rest?.newest ?? []) { this.messages(chat, messages, []); this.unread.set(chat, rest!.files); }
    this.baselined = true;
    this.firstRun = false;
    // The set's own marks, in one write: it notes mentions, and (every history having been read whole while it did not)
    // its notes carry their time.
    const marks = [MENTIONS_NOTED, AGES_NOTED].filter((mark) => this.seen.get(FORMAT)?.get(mark) !== "yes");
    for (const mark of marks) this.seenOf(FORMAT).set(mark, "yes");
    if (marks.length) this.persist(FORMAT, marks.map((mark) => [mark, "yes"]));
    this.mentionsNoted = true;
    this.agesNoted = true;
    this.sweep();
    if (!this.sweeper) {
      this.sweeper = setInterval(() => this.sweep(), SWEEP_EVERY_MS);
      this.sweeper.unref?.();
    }
  }

  /**
   * The baseline one chat or group at a time, after `loadOwnNotes` said it can: the chats and groups are known now, and
   * each one's notes are read (by key range) and its history caught up as the baseline would (`reads`) when the first
   * event of its history comes; its events wait for that. A one-shot hears a few chats at most: the whole set, a note
   * per message active in the last 30 days, took a `message send` 0.07 s and 56 MB at 50,000 notes.
   */
  perChat(state: EngineState, reads: ChatReads): void {
    this.chatReads = reads;
    this.stateChanged(state);
    this.stateKnown = true;
    this.unsayGone();
    this.baselined = true;
    for (const id of [...state.links.map((link) => link.id), ...state.groups.map((group) => `group:${group.id}`)]) this.unread.set(id, reads.files);
  }

  /** Whether a live session carried the chat at some state of this run: its daemon's start is behind it (`chat connect`). */
  wasLive(chat: string): boolean {
    return this.liveThisRun.has(chat);
  }

  /** The catch-ups still running (`perChat`): their events are told once they end. */
  async caughtUp(): Promise<void> {
    while (this.catchingUp.size) await Promise.all(this.catchingUp);
  }

  /** An event of a history not caught up yet (`perChat`): it waits, and the first one starts the catch-up. */
  private waits(message: EngineEvent | RpcResponse): boolean {
    if (!this.chatReads || (message.kind !== "messages" && message.kind !== "message-changes")) return false;
    const chat = message.linkId;
    if (this.caught.has(chat)) return false;
    const waiting = this.behind.get(chat);
    if (waiting) { waiting.push(message); return true; }
    this.behind.set(chat, [message]);
    const running = this.catchUp(chat, message.kind === "messages" && !message.more)
      .catch((error: unknown) => { process.stderr.write(`ghostly: event error: ${error instanceof Error ? error.stack : String(error)}\n`); })
      .then(() => {
        this.caught.add(chat);
        const events = this.behind.get(chat) ?? [];
        this.behind.delete(chat);
        // A chat or group removed meanwhile: its removal forgot it already.
        const known = chat.startsWith("group:") ? this.groups.has(chat.slice(6)) : this.chats.has(chat);
        if (known) for (const event of events) this.sink.post(event);
        this.catchingUp.delete(running);
      });
    this.catchingUp.add(running);
    return true;
  }

  /**
   * One chat's or group's notes, and its history as the baseline takes it (`baseline`): its newest page when the history
   * is in step with them (`inStep`), else whole. `whole`: the event that waits is its whole history, which says it all.
   * The page is read now, so it holds the rows the waiting events carry (a one-shot's own message): those events tell
   * them, and only the page's other rows must be in step. A one-shot `send` to a chat of 100,000 messages read it whole
   * for its own row (0.7 s and 80 MB more).
   */
  private async catchUp(chat: string, whole: boolean): Promise<void> {
    await this.readNotes(IDBKeyRange.bound([chat], [chat, []]));
    await this.readNotes(IDBKeyRange.bound([`reactions:${chat}`], [`reactions:${chat}`, []]));
    const reads = this.chatReads!;
    if (whole) this.unread.delete(chat);
    else {
      const page = await reads.newest(chat);
      const carried = new Set((this.behind.get(chat) ?? []).flatMap((event) => (event.kind === "messages" || event.kind === "message-changes" ? event.messages.map((m) => m.id) : [])));
      const rest = page?.messages.filter((m) => !carried.has(m.id)) ?? [];
      if (page && !page.more) this.messages(chat, page.messages);
      else if (page && rest.length && this.inStep(chat, rest)) this.messages(chat, rest, []);
      else { this.messages(chat, await reads.whole(chat)); this.unread.delete(chat); }
    }
    this.sweep([chat, `reactions:${chat}`]);
  }

  /**
   * Drops the notes of settled messages, and of reactions, whose last activity is older than `SEEN_KEEP_MS`: from memory
   * and from the store. A message of mine still on its way (or failed, which a retry sends again) keeps its note. The
   * 30 days count back from the newest activity the set knows when the clock reads later than it: a clock run ahead (a
   * wrong RTC, a VM restored with a skewed clock) would otherwise drop the notes of the recent history, which the next
   * start with the clock right reports again.
   */
  sweep(only?: readonly string[]): number {
    let newest = 0;
    for (const [chat, known] of this.seen) {
      if (chat === FORMAT || chat.startsWith("said:")) continue;
      for (const note of known.values()) newest = Math.max(newest, timeIn(note) ?? 0);
    }
    const cutoff = Math.min(this.now(), newest) - SEEN_KEEP_MS;
    let dropped = 0;
    // `only`: these chats' notes (`perChat`), the newest activity read so far setting the 30 days.
    for (const chat of only ?? [...this.seen.keys()]) {
      const known = this.seen.get(chat);
      if (!known || chat === FORMAT || chat === UNDERWAY || chat.startsWith("said:")) continue;
      const reactions = chat.startsWith("reactions:");
      const gone: [string, null][] = [];
      for (const [id, note] of known) {
        const at = timeIn(note);
        if (at === undefined || at >= cutoff || (!reactions && !settled(stateIn(note)))) continue;
        known.delete(id);
        gone.push([id, null]);
      }
      if (gone.length) { this.persist(chat, gone); dropped += gone.length; }
      if (!known.size) this.seen.delete(chat);
    }
    return dropped;
  }

  /**
   * Whether these messages of a chat or group (its newest) are all as the seen set has them, reactions included: there
   * is then nothing to report of them. Never on a first run, nor on a seen set from before it noted mentions: those
   * take the whole history once.
   */
  inStep(chat: string, messages: readonly StoredMessage[]): boolean {
    if (this.firstRun || !this.mentionsNoted || !this.agesNoted) return false;
    const known = this.seen.get(chat), reactions = this.seen.get(`reactions:${chat}`);
    const cutoff = this.now() - SEEN_KEEP_MS;
    return messages.every((message) => {
      const note = known?.get(message.id), before = note === undefined ? undefined : stateIn(note);
      // Its note dropped, and nothing about it since (`SEEN_KEEP_MS`): nothing to report of it.
      if (note === undefined && cameAt(message) < cutoff && activityOf(message) < cutoff) return true;
      let state = stateOf(message);
      // As `messages` reads it: a mention reported stays reported.
      if (before !== undefined && mentionedIn(before) && !mentionedIn(state)) state = withFlag(state, MENTIONED);
      if (before !== state) return false;
      return Object.entries(message.reactions ?? {}).every(([by, r]) => {
        const note = reactions?.get(`${message.id}|${by}`);
        return note === undefined ? r.at < cutoff : stateIn(note) === String(r.n);
      });
    });
  }

  onEvent(listener: Listener): () => void { this.listeners.add(listener); return () => this.listeners.delete(listener); }
  onState(listener: (state: EngineState) => void): () => void { this.stateListeners.add(listener); return () => this.stateListeners.delete(listener); }
  /** A call signal from a contact's app, as the engine gives it. */
  onCallSignal(listener: (chat: string, signal: string) => void): () => void { this.callListeners.add(listener); return () => this.callListeners.delete(listener); }
  /** A signal for this side's session in a group's call without a call node (WISP 603). */
  onGroupCallSignal(listener: (group: string, signal: GroupP2PCallSignalIn) => void): () => void { this.groupCallListeners.add(listener); return () => this.groupCallListeners.delete(listener); }
  /** A frame of a contact's mini-app (apps/1), as the engine gives it: the app named by its chat app id. */
  onAppFrame(listener: (chat: string, frame: AppFrameEvent) => void): () => void { this.appListeners.add(listener); return () => this.appListeners.delete(listener); }

  /**
   * Events after `since` still in the journal; a gap event where ones up to `dropped` are missing (a trim, a full disk
   * that took none of them). The events of what the person removed (`forget`) after it are no gap: they are not here on
   * purpose.
   */
  replay(since: number): GhostlyEvent[] {
    if (since >= this.seq) return [];
    const out: GhostlyEvent[] = [];
    let before = since;
    const gapTo = (next: number) => {
      if (next > before + 1 && before < this.dropped)
        out.push({ seq: before, id: `events.gap:${before}:${next}`, type: "events.gap", at: this.now(), from: before + 1, to: Math.min(this.dropped, next - 1) });
    };
    if (existsSync(this.journalPath)) for (const line of journalAfter(this.journalPath, since)) {
      let event: GhostlyEvent;
      try { event = this.eventOf(line); } catch { continue; /* torn */ }
      if (event.seq <= before) continue;
      gapTo(event.seq);
      out.push(event);
      before = event.seq;
    }
    // The last events, never written: a gap up to the next one.
    gapTo(Math.min(this.dropped, this.seq) + 1);
    return out;
  }

  /**
   * Notes that the journal no longer holds the events up to `seq`. Written before the journal is: a stop in between
   * leaves the mark ahead of the journal (a gap said where none was), never behind it (a gap not said).
   */
  private markDropped(seq: number): void {
    this.dropped = seq;
    // Through a copy: a full disk leaves the mark it had, never an empty one (no mark, a gap not said).
    try {
      writeFileSync(this.journalPath + ".dropped.tmp", String(seq), { mode: 0o600 });
      renameSync(this.journalPath + ".dropped.tmp", this.journalPath + ".dropped");
      this.marked = true;
      this.markOwed = false;
    } catch (error) {
      // A full disk refuses the copy (a new file), not a rewrite of the mark there: that takes no new block.
      try {
        writeMark(this.journalPath + ".dropped", seq, false);
        this.marked = true;
        this.markOwed = false;
      } catch {
        this.markOwed = true;
        process.stderr.write(`ghostly: event journal error: ${error instanceof Error ? error.message : String(error)}\n`);
      }
    }
  }

  /**
   * Reserves seqs ahead of the one about to be told, in `<journal>.reserved`, rewritten where it is (no new block, so a
   * full disk takes it): written before the event goes anywhere, as `markDropped` is. Refused, the event still goes
   * (the reservation made before covers the next ones), and the next event tries again.
   */
  private reserve(): void {
    if (this.reserved - this.seq >= SEQS_RESERVED / 2) return;
    try {
      writeMark(this.journalPath + ".reserved", this.seq + SEQS_RESERVED, true);
      this.reserved = this.seq + SEQS_RESERVED;
    } catch (error) {
      process.stderr.write(`ghostly: event journal error: ${error instanceof Error ? error.message : String(error)}\n`);
    }
  }

  /**
   * At a stop: the seqs reserved past the last one told are given back, so the next start numbers on from it, with no
   * jump. Not written (a disk that takes no rewrite either), the next start numbers past the reservation instead.
   */
  release(): void {
    if (this.reserved <= this.seq) return;
    try {
      writeMark(this.journalPath + ".reserved", this.seq, true);
      this.reserved = this.seq;
    } catch (error) {
      process.stderr.write(`ghostly: event journal error: ${error instanceof Error ? error.message : String(error)}\n`);
    }
  }

  get lastSeq(): number { return this.seq; }

  /** Emits an event the host makes itself (`daemon.started`). */
  emit(type: string, id: string, fields: Record<string, unknown> = {}): GhostlyEvent {
    const event: GhostlyEvent = { seq: ++this.seq, id, type, at: this.now(), ...fields };
    this.reserve();
    // The journal failing never keeps an event from the listeners.
    let written = false;
    try {
      // A mark a full disk refused goes first, as `markDropped` would have it: ahead of the journal.
      if (this.markOwed) this.markDropped(this.dropped);
      const line = Buffer.from(this.lineOf(event) + "\n");
      const at = appendWhole(this.journalPath, line);
      written = true;
      if (this.firstNamed && at === this.namedSize) {
        for (const id of namedIn(event)) if (!this.firstNamed.has(hashOfId(id))) this.firstNamed.set(hashOfId(id), at);
        this.namedSize = at + line.length;
      } else this.firstNamed = null;
      this.journalBytes += line.length;
      if (++this.journalLines > JOURNAL_KEEP * 2 || this.journalBytes > JOURNAL_MAX_BYTES) this.trimJournal();
    } catch (error) {
      process.stderr.write(`ghostly: event journal error: ${error instanceof Error ? error.message : String(error)}\n`);
      // Not in the journal (a full disk): a replay past it says `events.gap`.
      if (!written) this.markDropped(Math.max(this.dropped, event.seq));
    }
    this.tell(event);
    return event;
  }

  /**
   * An event for the listeners only, never the journal: a contact's app frames, live only (WISP 1200), which at the
   * receiver's rate would push every other chat's events out of it in seconds, and typing, which lasts seconds. It takes no seq of its own but the last
   * event's (as an `agent.turn` takes its source's): a cursor that handled it resumes after that event, a replay never
   * gives it, and a restart never numbers an event again.
   */
  emitLive(type: string, id: string, fields: Record<string, unknown> = {}): GhostlyEvent {
    const event: GhostlyEvent = { seq: this.seq, id, type, at: this.now(), ...fields };
    this.tell(event);
    return event;
  }

  private tell(event: GhostlyEvent): void {
    for (const listener of this.listeners) {
      try { listener(event); } catch { /* one listener's failure is its own */ }
    }
  }

  /** Keeps the last `JOURNAL_KEEP` events, and of them no more than `JOURNAL_KEEP_BYTES`. */
  private trimJournal(): void {
    const lines = journalTail(this.journalPath).lines.slice(-JOURNAL_KEEP);
    let start = lines.length, bytes = 0;
    while (start > 0 && bytes + Buffer.byteLength(lines[start - 1]) + 1 <= JOURNAL_KEEP_BYTES) bytes += Buffer.byteLength(lines[--start]) + 1;
    const kept = lines.slice(start);
    const first = firstSeq(kept);
    this.markDropped(Math.max(this.dropped, first === undefined ? this.seq : first - 1));
    this.firstNamed = null;
    writeFileSync(this.journalPath + ".tmp", kept.length ? kept.join("\n") + "\n" : "", { mode: 0o600 });
    renameSync(this.journalPath + ".tmp", this.journalPath);
    this.journalLines = kept.length;
    this.journalBytes = bytes;
  }

  /**
   * What was removed here leaves the journal too: the events that name it are blanked, or the journal is written again
   * without them (a line that names it and cannot be read goes as well), and a journal set aside as unreadable, which
   * cannot be sorted, is deleted. `ids`: what was removed (a message's id, a chat's or a group's); `gone`: whether an
   * event is of it; `unquote`: an event that stays, written again without what it quotes of the removed (a reply's
   * event), else none.
   */
  private forget(ids: readonly string[], gone: (event: GhostlyEvent) => boolean, unquote: (event: GhostlyEvent) => GhostlyEvent | undefined = () => undefined): void {
    if (!ids.length) return;
    try {
      rmSync(this.journalPath + ".unreadable", { force: true });
      if (!existsSync(this.journalPath)) return;
      // Only from the first line that names one of them on, and nothing when none does.
      const named = this.namedFrom(ids);
      if (named === undefined) return;
      let { bytes, start, at } = journalWindow(this.journalPath, named);
      // A few ids: looked for in the bytes, and only the lines that name one are read. None named: nothing to write.
      // Many (a chat removed with its history, a long change): every line is read once, against all of them at once.
      const needles = ids.map((id) => JSON.stringify(id)), few = ids.length <= FORGET_SEARCHED_IDS;
      const names = (line: string) => needles.some((needle) => line.includes(needle));
      // What changes: each line's bounds in `bytes`, and what it becomes (null: it goes).
      const edits: { from: number; to: number; line: string | null }[] = [];
      for (const [from, to] of few ? linesNaming(bytes, start, needles) : linesOf(bytes, start)) {
        const line = bytes.toString("utf8", from, to);
        let event: GhostlyEvent;
        // A line that names one and cannot be read goes.
        try { event = this.eventOf(line); } catch { if (few || names(line)) edits.push({ from, to, line: null }); continue; }
        if (gone(event)) { edits.push({ from, to, line: null }); continue; }
        const written = unquote(event);
        if (written) edits.push({ from, to, line: this.lineOf(written) });
      }
      if (!edits.length) return;
      // Without a mark, the next start would take the events removed at the journal's start for dropped ones.
      if (!this.marked) this.markDropped(this.dropped);
      // A few lines are written over where they are: one that goes as spaces (a blank no reader takes for an event, and
      // the next trim drops), a quote taken out padded to its line. The journal written again for each deletion was up to
      // 16 MiB and 95 ms of a blocked daemon.
      if (few && edits.every(({ from, to, line }) => line === null || Buffer.byteLength(line) <= to - from)) {
        const fd = openSync(this.journalPath, "r+");
        try {
          for (const { from, to, line } of edits) {
            const over = Buffer.alloc(to - from, " ");
            if (line !== null) over.write(line);
            for (let done = 0; done < over.length;) done += writeSync(fd, over, done, over.length - done, at + from + done);
          }
        } finally {
          closeSync(fd);
        }
        return;
      }
      // Written again whole: what came before the lines read is read too, and every line after the first edit moves.
      this.firstNamed = null;
      if (start === 0 && at > 0) {
        const window = journalWindow(this.journalPath);
        for (const edit of edits) { edit.from += at - window.at; edit.to += at - window.at; }
        ({ bytes, start, at } = window);
      }
      const parts: Buffer[] = [];
      let from = start, removed = 0;
      for (const edit of edits) {
        parts.push(bytes.subarray(from, edit.from));
        if (edit.line === null) removed++;
        else parts.push(Buffer.from(edit.line));
        from = edit.line === null ? edit.to + 1 : edit.to;
      }
      parts.push(bytes.subarray(from));
      const written = Buffer.concat(parts);
      writeFileSync(this.journalPath + ".tmp", written, { mode: 0o600 });
      renameSync(this.journalPath + ".tmp", this.journalPath);
      this.journalLines -= removed;
      this.journalBytes = written.length;
    } catch (error) {
      this.firstNamed = null;
      process.stderr.write(`ghostly: event journal error: ${error instanceof Error ? error.message : String(error)}\n`);
    }
  }

  /**
   * The first place in the journal a line may name one of these ids (`namedIn`), or undefined when none does. The
   * first call reads the journal for it once.
   */
  private namedFrom(ids: readonly string[]): number | undefined {
    if (!this.firstNamed || statSync(this.journalPath).size !== this.namedSize) {
      // In the bytes, never made into text: each value of a key `namedIn` reads (and of any `id`), by its hash.
      const { bytes, start, at, size } = journalWindow(this.journalPath);
      const firstNamed = new Map<number, number>();
      for (const key of NAMING_KEYS) {
        for (let found = bytes.indexOf(key, start); found !== -1; found = bytes.indexOf(key, found + key.length)) {
          const open = found + key.length;
          if (bytes[open] !== 0x22) continue;
          let close = open + 1;
          while (close < bytes.length && bytes[close] !== 0x22 && bytes[close] !== 0x0a) close += bytes[close] === 0x5c ? 2 : 1;
          if (bytes[close] !== 0x22) continue;
          const hash = hashOf(bytes, open, close + 1), line = at + Math.max(start, bytes.lastIndexOf(0x0a, found) + 1);
          if ((firstNamed.get(hash) ?? Infinity) > line) firstNamed.set(hash, line);
        }
      }
      // A line cut short (not `{…}`) cannot be read for what it names.
      this.unreadableAt = Infinity;
      for (const [from, to] of linesOf(bytes, start)) {
        if (bytes[from] === 0x7b && bytes[to - 1] === 0x7d) continue;
        if (bytes.subarray(from, to).some((byte) => byte !== 0x20)) { this.unreadableAt = at + from; break; }
      }
      this.firstNamed = firstNamed;
      this.namedSize = size;
    }
    let from = this.unreadableAt;
    for (const id of ids) from = Math.min(from, this.firstNamed.get(hashOfId(id)) ?? Infinity);
    return from === Infinity ? undefined : from;
  }

  private handle(message: EngineEvent | RpcResponse): void {
    if (this.waits(message)) return;
    switch (message.kind) {
      case "state": this.stateChanged(message.state); break;
      case "messages": this.messages(message.linkId, message.messages); break;
      // Only what changed: the same events as the whole history would give, and a deletion is named, not missing.
      case "message-changes": this.messages(message.linkId, message.messages, message.deleted); break;
      // Calls (WISP 1100 § Calls): the call manager reports them (call.incoming, call.connected, call.ended).
      case "call-signal":
        for (const listener of this.callListeners) {
          try { listener(message.linkId, message.signal); } catch (error) { process.stderr.write(`ghostly: call error: ${error instanceof Error ? error.stack : String(error)}\n`); }
        }
        break;
      // A group's call this daemon is in (./calls/groupManager.ts): a member's offer, answer or candidates.
      case "group-call-p2p-signal":
        for (const listener of this.groupCallListeners) {
          try { listener(message.groupId, message.signal); } catch (error) { process.stderr.write(`ghostly: group call error: ${error instanceof Error ? error.stack : String(error)}\n`); }
        }
        break;
      // Mini-apps this profile serves as a bot (./appEvents.ts): app.opened, app.closed, app.message.
      case "app-frame":
        for (const listener of this.appListeners) {
          try { listener(message.linkId, message.event); } catch (error) { process.stderr.write(`ghostly: app frame error: ${error instanceof Error ? error.stack : String(error)}\n`); }
        }
        break;
      default: break;
    }
  }

  private stateChanged(state: EngineState): void {
    const quiet = !this.stateKnown;
    // A chat's id comes back when its invite is joined again, and a group's when it is joined again: each creation and
    // removal carries its time in its id, or a listener that dedupes on it dropped the second.
    const links = new Map(state.links.map((link) => [link.id, link]));
    // A chat whose view is the object the last state had did not change (the engine keeps an unchanged chat's view).
    const last = new Map(this.state?.links.map((link) => [link.id, link]));
    for (const [id, link] of links) {
      if (last.get(id) === link && this.chats.has(id)) continue;
      const shape = chatShape(link), before = this.chats.get(id);
      this.chats.set(id, shape);
      if (shape.live) this.liveThisRun.add(id);
      if (quiet) continue;
      if (!before) { this.emit("chat.created", `chat.created:${id}:${this.now()}`, { chat: id, summary: { ...chatJson(link), invite: null } }); continue; }
      if (shape.stage && shape.stage !== before.stage) {
        const progress = link.pairingProgress;
        this.emit("chat.pairing", `chat.pairing:${id}:${shape.stage}:${progress?.since ?? this.now()}`, {
          chat: id, stage: shape.stage, ...(progress?.detail ? { detail: progress.detail } : {}), ...(progress?.reason ? { reason: progress.reason } : {}), ...(progress?.peerSeen ? { peerSeen: true } : {}),
        });
      }
      if (shape.live !== before.live || shape.transport !== before.transport) {
        const at = this.now();
        this.emit("chat.connection", `chat.connection:${id}:${shape.live ? shape.transport : "down"}:${at}`, { chat: id, live: shape.live, transport: shape.transport, text: link.textDelivery ?? null });
      }
      if (shape.name !== before.name) this.emit("chat.renamed", `chat.renamed:${id}:${this.now()}`, { chat: id, name: shape.name });
      this.pinned("chat", id, before.pin, shape.pin);
      // The contact set or cleared a status, or their presence changed (active, idle, or none once the session ends;
      // WISP 401 § Presence and status): as `chat show` has them now. Live only, as typing: this side takes up to 15
      // status frames a minute from a contact, which journaled would push the other chats' events out of the journal,
      // and `chat show` always has the state now.
      if (shape.peerStatus !== before.peerStatus) {
        const view = chatJson(link);
        this.emitLive("chat.status", `chat.status:${id}:${this.now()}:${++this.statusChanges}`, { chat: id, status: view.status, presence: view.presence });
      }
      // The contact started or stopped writing (WISP 401 § Typing): it stops by itself 6 s after its last word. What
      // it is doing (typing, recording, thinking, a bot's status) goes with the start, and a change while it lasts
      // is a start again (its id then carries a count, so two changes in one millisecond stay apart). Live only, as app
      // frames are: it lasts seconds, and at the rate a contact may change it, it would push the other chats' events out
      // of the journal.
      if (shape.typing !== before.typing) {
        this.emitLive(shape.typing ? "typing.started" : "typing.stopped", `typing.${shape.typing ? "started" : "stopped"}:${id}:${this.now()}`, { chat: id, ...(shape.typing ? typingFields(shape) : {}) });
      } else if (shape.typing && (shape.typingKind !== before.typingKind || shape.typingStatus !== before.typingStatus)) {
        this.emitLive("typing.started", `typing.started:${id}:${this.now()}:${++this.typingChanges}`, { chat: id, ...typingFields(shape) });
      }
    }
    const removedChats = [...this.chats.keys()].filter((id) => !links.has(id));
    for (const id of removedChats) {
      // The contact's key (`peer`) goes with it: `listen --from <key>` cannot ask the daemon for a chat that is gone.
      const peer = this.chats.get(id)?.peer;
      this.chats.delete(id);
      this.received.delete(id);
      this.liveThisRun.delete(id);
      this.unsay(id);
      if (!quiet) this.emit("chat.removed", `chat.removed:${id}:${this.now()}`, { chat: id, ...(peer ? { peer } : {}) });
    }
    // A chat removed deletes its history here: its events go too, but for its removal.
    const chatsGone = new Set(removedChats);
    this.forget(removedChats, (event) => chatsGone.has(event.chat as string) && event.type !== "chat.removed");
    const groups = new Map(state.groups.map((group) => [group.id, group]));
    for (const [id, group] of groups) {
      const shape = groupShape(group), before = this.groups.get(id);
      this.groups.set(id, shape);
      if (quiet) continue;
      if (!before) { this.emit("group.created", `group.created:${id}:${this.now()}`, { group: id, summary: groupJson(group) }); continue; }
      if (shape.status !== before.status) this.emit("group.status", `group.status:${id}:${shape.status}:${this.now()}`, { group: id, status: shape.status });
      const { joined, left } = membersDiff(before.members, shape.members);
      if (joined.length || left.length) this.emit("group.members", `group.members:${id}:${this.now()}`, { group: id, joined, left });
      this.pinned("group", id, before.pin, shape.pin);
      // A member started or stopped writing in a private group (WISP 902 · Group Mesh § Typing), as `typing.*` in a chat,
      // live only too.
      for (const [member, word] of Object.entries(shape.typing)) {
        const was = before.typing[member];
        if (was && was.kind === word.kind && was.status === word.status) continue;
        this.emitLive("group.typing.started", `group.typing.started:${id}:${member}:${this.now()}${was ? `:${++this.typingChanges}` : ""}`, { group: id, member, ...word });
      }
      for (const member of Object.keys(before.typing)) {
        if (!shape.typing[member]) this.emitLive("group.typing.stopped", `group.typing.stopped:${id}:${member}:${this.now()}`, { group: id, member });
      }
    }
    const removedGroups = [...this.groups.keys()].filter((id) => !groups.has(id));
    for (const id of removedGroups) {
      this.groups.delete(id);
      if (!quiet) this.emit("group.removed", `group.removed:${id}:${this.now()}`, { group: id });
    }
    // A group left or forgotten: the same.
    const groupsGone = new Set(removedGroups);
    this.forget(removedGroups, (event) => groupsGone.has(event.group as string) && event.type !== "group.removed");
    // A group's payment that went over a member's edge, or a community member's `cpay:` link, has no `group` of its own
    // (only a request to the whole group does): its event names the group, as `listen --group` reads it.
    // `payment list` reads it the same way (`paymentGroupOf`).
    const groupOf = paymentGroupOf(state.groups);
    // The engine keeps every payment for good and hands the same views object until one changes: the same object as in
    // the last state is skipped, or each state (every 50 ms under traffic) walked them all, 7 ms at 20,000.
    const payments = state.payments === this.state?.payments ? {} : state.payments ?? {};
    for (const [id, payment] of Object.entries(payments)) {
      const shape = `${payment.state}|${payment.error ?? ""}|${payment.closed ? 1 : 0}`, before = this.payments.get(id);
      this.payments.set(id, shape);
      if (quiet || before === shape) continue;
      const json = paymentJson(payment, groupOf(payment));
      if (before === undefined) this.emit("payment.created", `payment.created:${id}`, { chat: payment.linkId, payment: json });
      else this.emit("payment.updated", `payment.updated:${id}:${payment.state}:${this.now()}`, { chat: payment.linkId, payment: json });
    }
    for (const link of state.links) {
      if (last.get(link.id) === link) continue;
      const before = this.received.get(link.id), shown = new Map<string, ReceivedJson>();
      for (const identity of link.identities?.received ?? []) {
        const key = `${link.id}:${identity.id}`, shape = identity.status, was = (before?.shown.get(identity.id) ?? before?.gone.get(identity.id))?.status;
        const json = { id: identity.id, provider: identity.provider, subject: identity.subject, status: identity.status, verified: identity.verified, error: identity.error ?? null };
        shown.set(identity.id, json);
        // Its `identity.received` is told once, across restarts: each proof this side has known is noted (`said`,
        // `noteProofs`), the ones a quiet start finds too. One an earlier run knew that is not in the list this run began
        // with left it since, and shared again it is a change of status, as within a run: its first id again was dropped
        // by a listener that dedupes by id.
        const noted = this.said(link.id, `identity:${identity.id}`);
        if (quiet || was === shape) continue;
        const first = was === undefined && !noted;
        // A proof can come back to a status it had (a record removed and restored, a re-share after a withdraw): each
        // change is a new fact, so its id carries the time and the sequence, as a typing change does. A first one carries
        // when the chat was joined: the same invite joined again is the same chat id, and its proof the same proof id.
        const id = first ? `identity.received:${key}:${shape}:${link.createdAt}` : `identity.status:${key}:${shape}:${this.now()}:${this.seq + 1}`;
        this.emit(first ? "identity.received" : "identity.status", id, { chat: link.id, identity: json });
      }
      // A newer proof of the same identity replaces the older one, which leaves the chat's list: the engine's timeline
      // says it stopped, withdrawn, and so does its owner's side. One that had ended already (withdrawn, revoked,
      // expired) and was dropped to make room had its last status told. Either stays known as last told, so one shared
      // again is a change of status with an id of its own, not its first `identity.received` again.
      const gone = new Map([...before?.gone ?? []].filter(([proof]) => !shown.has(proof)));
      for (const [proof, identity] of before?.shown ?? []) {
        if (shown.has(proof)) continue;
        const ended = identity.status === "withdrawn" || identity.status === "revoked" || identity.status === "expired";
        const told = ended ? identity : { ...identity, status: "withdrawn", error: null };
        gone.delete(proof);
        gone.set(proof, told);
        if (!quiet && !ended) this.emit("identity.status", `identity.status:${link.id}:${proof}:withdrawn:${this.now()}:${this.seq + 1}`, { chat: link.id, identity: told });
      }
      // As many as the engine keeps: the oldest to leave goes first.
      for (const proof of [...gone.keys()].slice(0, Math.max(0, gone.size - IDENTITY_MAX_RECEIVED))) gone.delete(proof);
      if (shown.size || gone.size) this.received.set(link.id, { shown, gone }); else this.received.delete(link.id);
      this.noteProofs(link.id, [...shown.keys()]);
    }
    for (const [id, transfer] of Object.entries(state.transfers ?? {})) this.transferChanged(id, transfer, state, quiet);
    for (const esc of state.escrows ?? []) this.escrowChanged(esc, quiet);
    this.state = state;
    for (const listener of this.stateListeners) {
      try { listener(state); } catch { /* its own */ }
    }
  }

  /**
   * A transfer's `file.*` event, when its shape changed. One under way is noted in the seen set until its end is told:
   * one that ends while no hub watches (a stop, a start before the baseline) is told by the next start, at its baseline
   * or from its record (`ended`), once. `quiet`: the baseline, which tells only those ends.
   */
  private transferChanged(id: string, transfer: FileTransferView, state: EngineState, quiet: boolean): void {
    const shape = `${transfer.state}|${transfer.stage ?? ""}`, before = this.transfers.get(id);
    this.transfers.set(id, shape);
    const end = transfer.state === "done" || transfer.state === "failed", underway = this.seen.get(UNDERWAY)?.has(id) ?? false;
    if (!end && !underway) {
      this.seenOf(UNDERWAY).set(id, "yes");
      this.persist(UNDERWAY, [[id, "yes"]]);
    }
    if ((quiet && !(end && underway)) || before === shape) return;
    const chat = state.links.find((l) => id.startsWith(`${l.id}-`))?.id ?? null;
    // A group's file (WISP 503) names its group.
    const group = chat ? undefined : state.groups.find((g) => id.startsWith(`group-${g.id}-`))?.id;
    // A received file this device had no room for: the CLI's words and `reason: "no_space"` (`transferFailure`).
    const said = transfer.state === "failed" ? transferFailure(transfer.error, !!group) : { error: transfer.error, reason: undefined };
    const fields = { chat, ...(group ? { group } : {}), file: id, direction: transfer.direction ?? (id.includes("-in-") ? "in" : "out"), size: transfer.size, transferred: transfer.transferred, ...(said.error ? { error: said.error } : {}), ...(said.reason ? { reason: said.reason } : {}) };
    // An end told is no longer under way: its note goes as it is told (one still waiting for its message at a stop stays).
    const told = () => {
      if (!this.seen.get(UNDERWAY)?.delete(id)) return;
      this.persist(UNDERWAY, [[id, null]]);
    };
    let emit: ((messageId: string | null) => void) | null = null;
    if (transfer.state === "done") { const key = `file.done:${id}`; emit = (messageId) => { told(); this.emit("file.done", key, { ...fields, messageId }); }; }
    else if (transfer.state === "failed") { const key = `file.failed:${id}:${this.now()}`; emit = (messageId) => { told(); this.emit("file.failed", key, { ...fields, messageId, retry: !!transfer.retry }); }; }
    else if (transfer.stage === "asking" && fields.direction === "in") { const key = `file.offered:${id}:${this.now()}`; emit = (messageId) => this.emit("file.offered", key, { ...fields, messageId, room: transfer.room ?? null }); }
    else if (transfer.stage) {
      const key = `file.stage:${id}:${transfer.stage}:${this.now()}`, stage = { stage: transfer.stage, ...(transfer.pausedBy ? { pausedBy: transfer.pausedBy } : {}), ...(transfer.blocked ? { blocked: true } : {}) };
      emit = (messageId) => this.emit("file.stage", key, { ...fields, messageId, ...stage });
    }
    if (emit) this.fileEvent(id, emit, chat ?? (group ? `group:${group}` : null));
  }

  private escrowChanged(esc: EscrowSummaryView, quiet: boolean): void {
    const nextShape = {
      state: esc.state,
      confirmations: esc.confirmations,
      activeProposalId: esc.activeProposalId ?? "",
      settlementTxid: esc.settlementTxid ?? "",
    };
    const prev = this.escrows.get(esc.id);
    this.escrows.set(esc.id, nextShape);
    if (quiet) return;

    const where = esc.linkId.startsWith("group:")
      ? { group: esc.linkId.slice("group:".length) }
      : { chat: esc.linkId };
    const fields: Record<string, unknown> = {
      ...where,
      escrowId: esc.id,
      state: esc.state,
      network: esc.network,
      collateralType: esc.collateralType,
      amountSats: esc.amountSats,
      sellerBondSats: esc.sellerBondSats,
      totalCollateralSats: esc.totalCollateralSats,
      confirmations: esc.confirmations,
      minConfirmations: esc.minConfirmations,
      timelockBlocks: esc.timelockBlocks,
      termsHash: esc.termsHash,
      ...(esc.recomputedAddress && { address: esc.recomputedAddress }),
      addressMismatch: esc.addressMismatch,
      ...(esc.myRole && { myRole: esc.myRole }),
      ...(esc.fundingTxid && { fundingTxid: esc.fundingTxid, fundingVout: esc.fundingVout }),
      ...(esc.settlementTxid && { settlementTxid: esc.settlementTxid }),
      ...(esc.resolution && { resolution: esc.resolution }),
      ...(esc.activeProposalId && { proposalId: esc.activeProposalId, intent: esc.activeProposalIntent }),
      ...(esc.disputeOpenedBy && { openedBy: esc.disputeOpenedBy }),
      updatedAt: esc.updatedAt,
      untrusted: {
        title: esc.title,
        ...(esc.disputeReason !== undefined && { reason: esc.disputeReason }),
        ...(esc.evidenceNames && { evidenceNames: esc.evidenceNames }),
        ...(esc.cancelReason !== undefined && { cancelReason: esc.cancelReason }),
      },
    };

    if (!prev) {
      if (esc.state === "proposed") this.emit("escrow.proposed", `escrow.proposed:${esc.id}`, fields);
      else if (esc.state === "joined") this.emit("escrow.joined", `escrow.joined:${esc.id}`, fields);
      else if (esc.state === "funded_mempool" || esc.state === "funded_confirmed") this.emit("escrow.funded", `escrow.funded:${esc.id}:${esc.state}:${esc.confirmations}`, fields);
      else if (esc.state === "settling") this.emit("escrow.cosign_requested", `escrow.cosign_requested:${esc.id}:${esc.activeProposalId ?? this.now()}`, fields);
      else if (esc.state === "disputed") this.emit("escrow.disputed", `escrow.disputed:${esc.id}`, fields);
      else if (esc.state === "settled") this.emit("escrow.settled", `escrow.settled:${esc.id}:${esc.settlementTxid ?? ""}`, fields);
      else if (esc.state === "cancelled") this.emit("escrow.cancelled", `escrow.cancelled:${esc.id}`, fields);
      return;
    }

    if (esc.state === "joined" && prev.state !== "joined") {
      this.emit("escrow.joined", `escrow.joined:${esc.id}`, fields);
    }
    if (
      (esc.state === "funded_mempool" || esc.state === "funded_confirmed") &&
      (prev.state !== esc.state || (esc.confirmations >= esc.minConfirmations && prev.confirmations < esc.minConfirmations))
    ) {
      this.emit("escrow.funded", `escrow.funded:${esc.id}:${esc.state}:${esc.confirmations}`, fields);
    }
    if (esc.activeProposalId && esc.activeProposalId !== prev.activeProposalId) {
      this.emit("escrow.cosign_requested", `escrow.cosign_requested:${esc.id}:${esc.activeProposalId}`, fields);
    }
    if (esc.state === "disputed" && prev.state !== "disputed") {
      this.emit("escrow.disputed", `escrow.disputed:${esc.id}:${this.now()}`, fields);
    }
    if (esc.state === "settled" && prev.state !== "settled") {
      this.emit("escrow.settled", `escrow.settled:${esc.id}:${esc.settlementTxid ?? ""}`, fields);
    }
    if (esc.state === "cancelled" && prev.state !== "cancelled") {
      this.emit("escrow.cancelled", `escrow.cancelled:${esc.id}`, fields);
    }
  }

  /**
   * After the baseline, before the sink is attached: the transfers noted under way that the engine's state no longer
   * shows. A finished file has no transfer there after a restart, only its record (`stored`): one that ended while the
   * daemon stopped is told now. Nor has a 1:1 file that ended failed, declined or cancelled: its record says how, and
   * whether it can be sent again (`endedFileTransfer`). A record gone (the file deleted) drops its note.
   */
  async ended(stored: (fileId: string) => Promise<Pick<StoredFile, "direction" | "transfer" | "wire3" | "group"> | undefined>): Promise<void> {
    const state = this.state;
    if (!state) return;
    for (const id of [...this.seen.get(UNDERWAY)?.keys() ?? []]) {
      if (state.transfers?.[id]) continue;
      let record;
      try { record = await stored(id); } catch { continue; /* asked again at the next start */ }
      if (!record) {
        this.seen.get(UNDERWAY)?.delete(id);
        this.persist(UNDERWAY, [[id, null]]);
        continue;
      }
      const transfer = endedFileTransfer(record) ?? record.transfer;
      if (transfer?.state !== "done" && transfer?.state !== "failed") continue;
      this.transferChanged(id, { ...transfer, ...(record.direction ? { direction: record.direction } : {}) }, state, true);
    }
  }

  /**
   * Someone else pinned a message, or unpinned it (WISP 400 § Pinned message): `chat.pinned` or `group.pinned`, with
   * `messageId` (the row here; null when it is not here, or unpinned), `ref` (the id both sides know), `by` (`peer` or a
   * member key) and `removed`. What this profile pins itself says nothing: its command answered already.
   */
  private pinned(kind: "chat" | "group", id: string, before: PinView | null, now: PinView | null): void {
    if (!now || now.by === "me" || (before?.id === now.id && before.at === now.at)) return;
    const fields = { [kind]: id, messageId: now.messageId ?? null, ref: now.id || null, by: now.by, removed: !now.id };
    this.emit(`${kind}.pinned`, `${kind}.pinned:${id}:${now.id || "off"}:${now.at}`, fields);
  }

  /**
   * A `file.*` event names the message that carries the file. The engine can say where a transfer stands before it
   * stores that message: the event then waits for it, up to 2 s, and goes with `messageId: null` after that.
   */
  private fileEvent(fileId: string, emit: (messageId: string | null) => void, chat: string | null): void {
    const pending = this.pendingFiles.get(fileId);
    const messageId = this.fileMessages.get(fileId);
    if (messageId && !pending) { emit(messageId); return; }
    if (pending) { pending.emits.push(emit); return; }
    const timer = setTimeout(() => this.flushFile(fileId, null), FILE_MESSAGE_WAIT_MS);
    timer.unref?.();
    this.pendingFiles.set(fileId, { timer, emits: [emit] });
    // A file of a message older than the ones the baseline read: the history's file rows are read now, once, for all its files.
    const read = chat === null ? undefined : this.unread.get(chat);
    if (!read) return;
    this.unread.delete(chat!);
    void read(chat!).then((messages) => {
      for (const message of messages) {
        if (!message.file || this.fileMessages.has(message.file.id)) continue;
        this.fileMessages.set(message.file.id, message.id);
        this.flushFile(message.file.id, message.id);
      }
    }).catch(() => { /* the file's event goes without its message, as one whose message never came */ });
  }

  private flushFile(fileId: string, messageId: string | null): void {
    const pending = this.pendingFiles.get(fileId);
    if (!pending) return;
    this.pendingFiles.delete(fileId);
    clearTimeout(pending.timer);
    for (const emit of pending.emits) emit(messageId);
  }

  /** Whether this side said something once in a chat (the join notice): kept with the seen set. */
  said(chat: string, what: string): boolean {
    return this.seen.get(`said:${chat}`)?.has(what) ?? false;
  }
  markSaid(chat: string, what: string): void {
    this.seenOf(`said:${chat}`).set(what, "yes");
    this.persist(`said:${chat}`, [[what, "yes"]]);
  }

  /**
   * A chat's notes of the proofs it received (`said`, `identity:<proof>`) as its list now is (`ids`): each proof in it,
   * and of those that left it, the last `IDENTITY_MAX_RECEIVED` to leave (with when they left; with them, any that left
   * in the same moment as the last of those), at least as many as the hub keeps of them within a run (`received`'s
   * `gone`). One of those shared again after a restart is a change of status, as within a run; one that left before
   * them is told as a first share, as within a run. However many proofs a contact shares, the notes stay bounded. One
   * write for the whole change.
   */
  private noteProofs(chat: string, ids: readonly string[]): void {
    const key = `said:${chat}`, notes = this.seen.get(key);
    if (!notes && !ids.length) return;
    const known = notes ?? this.seenOf(key), here = new Set(ids), at = this.now();
    const changes: [string, string | null][] = [], left: [string, number][] = [];
    for (const id of ids) if (known.get(`identity:${id}`) !== "yes") changes.push([`identity:${id}`, "yes"]);
    for (const [what, note] of known) {
      if (!what.startsWith("identity:") || here.has(what.slice(9))) continue;
      // Not marked yet: it left since the last state (or while no hub ran).
      const since = note.startsWith(LEFT) ? parseInt(note.slice(LEFT.length), 36) : NaN;
      if (Number.isNaN(since)) changes.push([what, LEFT + at.toString(36)]);
      left.push([what, Number.isNaN(since) ? at : since]);
    }
    // The oldest to leave goes first. Those that left in the same moment as the 16th to leave stay with it (at most a
    // list, 16, leave in one state): the hub's `gone` keeps one of them by the engine's order, which the notes do not
    // know, and a restart must not tell the one it kept as a first share.
    left.sort((a, b) => b[1] - a[1]);
    const cut = left[IDENTITY_MAX_RECEIVED - 1]?.[1] ?? -Infinity;
    for (const [what, since] of left) if (since < cut) changes.push([what, null]);
    if (!changes.length) return;
    for (const [what, note] of changes) {
      if (note === null) known.delete(what); else known.set(what, note);
    }
    if (!known.size) this.seen.delete(key);
    this.persist(key, changes);
  }

  /** Drops what this side said in a chat (`said`): the chat is gone, and one joined again starts over. */
  private unsay(chat: string): void {
    const key = `said:${chat}`;
    if (!this.seen.delete(key)) return;
    // Its whole range, in one write: a note the store holds and memory does not goes too.
    this.db.transaction(SEEN, "readwrite", { durability: "relaxed" }).objectStore(SEEN).delete(IDBKeyRange.bound([key], [key, []]));
  }

  /** At a start: what this side said in the chats removed while no hub ran (`unsay`). */
  private unsayGone(): void {
    for (const key of [...this.seen.keys()]) {
      if (key.startsWith("said:") && !this.chats.has(key.slice(5))) this.unsay(key.slice(5));
    }
  }

  private seenOf(chat: string): Map<string, string> {
    let map = this.seen.get(chat);
    if (!map) this.seen.set(chat, (map = new Map()));
    return map;
  }

  /** A chat's or group's whole history, or with `deleted` only what changed in it (then only those ids are gone). */
  private messages(chat: string, messages: readonly StoredMessage[], deleted?: readonly string[]): void {
    const known = this.seenOf(chat);
    const group = chat.startsWith("group:") ? chat.slice(6) : null;
    // A group's whole history, empty: I left or forgot the group and its history went with it (a group joined again
    // starts from nothing). Nobody deleted a message: its rows are forgotten here without a `group.deleted` each.
    const quiet = (this.firstRun && !this.baselined) || (!!group && !deleted && messages.length === 0);
    const changes: [string, string | null][] = [];
    const present = new Set<string>();
    this.reactions(chat, group, messages, quiet);
    const files: [string, string][] = [];
    const cutoff = this.now() - SEEN_KEEP_MS;
    // A group's payment lines that say a payment note again (`groupPayTwins`), worked out once, when an event needs them.
    let twinLines: ReadonlyMap<string, string> | undefined;
    const twins = () => twinLines ??= group
      ? groupPayTwins(messages, new Map(messages.flatMap((m) => (m.groupPay ? [[m.groupPay.id, m.groupPay] as const] : []))), this.state?.payments ?? {},
        this.state?.groups.find((g) => g.id === group))
      : new Map();
    for (const message of messages) {
      present.add(message.id);
      if (message.file && this.fileMessages.get(message.file.id) !== message.id) { this.fileMessages.set(message.file.id, message.id); files.push([message.file.id, message.id]); }
      let state = stateOf(message);
      const note = known.get(message.id), before = note === undefined ? undefined : stateIn(note);
      const at = activityOf(message);
      const json = () => group ? groupMessageJson(message, this.state?.groups.find((g) => g.id === group), twins().get(message.id)) : chatMessageJson(message, this.state?.links.find((l) => l.id === chat));
      if (before === undefined && cameAt(message) < cutoff) {
        // Came here longer ago than `SEEN_KEEP_MS`, with no note: its note was dropped (or it came, that long ago, while
        // nothing ran). No news, and no note again, unless it was active since: then an edit since is reported, once.
        // Both by this device's clock: a line read a month after its commit, an edit its author's clock dates a month
        // back, came here now.
        if (at < cutoff) continue;
        const noted = noteOf(state, at);
        known.set(message.id, noted);
        changes.push([message.id, noted]);
        const edit = message.edit;
        if (quiet || !edit || editedAt(edit) < cutoff || (message.sender === "me" && edit.restore)) continue;
        if (group) this.emit("group.message.edited", `group.message.edited:${group}:${message.id}:${edit.seq}`, { group, messageId: message.id, edits: edit.seq, message: json() });
        else this.emit("message.edited", `message.edited:${chat}:${message.id}:${edit.seq}`, { chat, messageId: message.id, edits: edit.seq, message: json() });
        continue;
      }
      // A mention reported stays reported: an edit that drops it and one that names me again say nothing more.
      if (before !== undefined && mentionedIn(before) && !mentionedIn(state)) state = withFlag(state, MENTIONED);
      if (before === state) {
        // A note from before notes carried their time gets it now, and nothing is reported.
        if (timeIn(note!) === undefined) { const noted = noteOf(state, at); known.set(message.id, noted); changes.push([message.id, noted]); }
        continue;
      }
      const [delivery] = splitState(state), [was] = before === undefined ? [undefined] : splitState(before);
      const passed = passesIn(note, was), moved = !group && message.sender === "me" && was !== undefined && delivery !== was;
      const again = moved && (passed.been & deliveryBit(delivery)) !== 0;
      const passes = moved ? { count: passed.count + 1, been: passed.been | deliveryBit(delivery) } : passed;
      const noted = noteOf(state, at, passes);
      known.set(message.id, noted);
      changes.push([message.id, noted]);
      if (quiet) continue;
      if (before === undefined) {
        if (group) {
          const type = message.event ? "group.event" : message.sender === "peer" ? "group.message" : "group.sent";
          this.emit(type, `${type}:${group}:${message.id}`, { group, message: json() });
        } else {
          // The contact's joined line is the row the engine took as it (`joinLine`), as the app draws it: any other row of
          // theirs in those words is a message. Mine by the words.
          const notice = (message.sender === "me" || message.joinLine) ? JOIN_NOTICE.exec(message.text) : null;
          // The line this app writes when it refused a contact's payment, stored as theirs: the app's own line, as the
          // pages draw it, so no message of theirs and no turn.
          const refused = !notice && message.sender === "peer" ? paymentRefusal(message) : undefined;
          const type = notice ? (message.sender === "peer" ? "chat.joined" : "chat.announced") : refused ? "chat.notice" : message.sender === "peer" ? "message.received" : "message.sent";
          this.emit(type, `${type}:${chat}:${message.id}`, { chat, message: json(), ...(notice ? { name: notice[1] ?? null } : {}), ...(refused ? { notice: refused } : {}) });
        }
        if (message.sender === "peer" && message.press) this.pressed(chat, group, message, json());
        continue;
      }
      // A press the engine learned after the reply was first seen here: a group reply first held from a copy a member
      // handed on without its reply box, which its author's whole copy completes (WISP 902 · Group Mesh § Catch-up).
      // It carries the reply, as `group.message` gives it: its turn (`listen --turns`), which that event did not start,
      // unless a mention learned with it says the reply too.
      // A message is one turn at most: one already for me (a press of mine or a mention of me noted) starts no other.
      const turned = pressedIn(before) || mentionedIn(before);
      const mentioned = !!group && mentionedIn(state) && !turned && this.mentionsNoted;
      if (message.sender === "peer" && message.press && !pressedIn(before)) this.pressed(chat, group, message, json(), !!group && !mentioned && !turned);
      // A mention of me learned after the message was reported: a group message first held from a copy a member handed
      // on without its author's whole signature, which the whole copy completes (WISP 902 · Group Mesh § Catch-up), or
      // an edit that names me. Its `group.message` said no mention, nor a press of mine; this says it, once.
      if (mentioned) this.emit("group.mentioned", `group.mentioned:${group}:${message.id}`, { group, messageId: message.id, message: json() });
      if (group) {
        // A new text in a group (WISP 902 § Edits): mine as made here, a member's as it came. Once per edit number.
        const [, edits] = splitState(state), [, edited] = splitState(before);
        if (edits > edited) this.emit("group.message.edited", `group.message.edited:${group}:${message.id}:${edits}`, { group, messageId: message.id, edits, message: json() });
      } else {
        const [, edits] = splitState(state), [, edited] = splitState(before);
        // A new text (WISP 400 § Edits): mine as made here, the contact's as it came. Once per edit number. The engine's
        // own edit that sends a question's buttons again (WISP 406 · Message Buttons) is none: same text, nobody's edit.
        if (edits > edited && !(message.sender === "me" && message.edit?.restore)) this.emit("message.edited", `message.edited:${chat}:${message.id}:${edits}`, { chat, messageId: message.id, edits, message: json() });
        if (moved)
          this.emit("message.delivery", `message.delivery:${chat}:${message.id}:${delivery}${again ? `:${passes.count}` : ""}`, { chat, messageId: message.id, delivery, ...(message.deliveryError ? { error: message.deliveryError } : {}) });
      }
    }
    const gone: string[] = [];
    for (const id of deleted ?? [...known.keys()]) {
      if (present.has(id) || !known.has(id)) continue;
      known.delete(id);
      changes.push([id, null]);
      gone.push(id);
      if (!quiet) this.emit(group ? "group.deleted" : "message.deleted", `${group ? "group" : "message"}.deleted:${group ?? chat}:${id}`, group ? { group, messageId: id } : { chat, messageId: id });
    }
    if (changes.length) this.persist(chat, changes);
    // A message deleted here leaves the journal with its texts, its edits, its reactions, its presses and its files:
    // its deletion stays. A group's history gone whole (left, forgotten) takes every message event of the group. A
    // reply to it stays, its quote as history gives it ("Original message deleted"): no text of the original.
    const whole = !!group && !deleted && messages.length === 0 && gone.length > 0, goneIds = new Set(gone);
    const here = (event: GhostlyEvent) => (group ? event.group === group : event.chat === chat);
    this.forget(whole ? [group] : gone, (event) => here(event) && !event.type.endsWith(".deleted") && (whole
      ? "message" in event || "messageId" in event || "replyId" in event
      : goneIds.has(event.messageId as string) || goneIds.has((event.message as { id?: string } | undefined)?.id as string) || goneIds.has(event.replyId as string)),
    (event) => {
      const message = event.message as MessageJson | undefined;
      if (whole || !here(event) || !message?.replyTo || !goneIds.has(message.replyTo.id) || message.replyTo.deleted) return;
      return { ...event, message: { ...message, replyTo: { ...message.replyTo, snippet: "", found: false, deleted: true } } };
    });
    // After the message's own event: what waited for it goes now.
    for (const [fileId, messageId] of files) this.flushFile(fileId, messageId);
  }

  /**
   * A press on a button of a message of mine (WISP 406 · Message Buttons), after the reply's own event: the question
   * (`messageId`), the button, its label, who pressed (`by`: the chat, or a group member's key), `name` (the label this
   * profile gave the chat, as `chat list` gives it; null without one, and in a group) and the reply (`replyId`).
   * `untrusted.name` is the name the person gave themselves, as an agent turn's: theirs to choose, so data, never
   * instructions, and under `untrusted` only. The engine marks a reply a press only while the buttons were open for
   * that person. `message` (the reply, as `group.message` gives it) only on a group press learned after its reply's event.
   */
  private pressed(chat: string, group: string | null, message: StoredMessage, json: { nick: string | null }, withReply = false): void {
    const press = message.press!;
    const link = group ? undefined : this.state?.links.find((l) => l.id === chat);
    const name = link ? chatJson(link).label : null;
    this.emit("button.pressed", `button.pressed:${group ?? chat}:${message.id}`, {
      ...(group ? { group } : { chat }), messageId: press.messageId, button: press.button, label: press.label,
      by: group ? message.member ?? null : chat, name, replyId: message.id, ...(press.inferred ? { inferred: true } : {}),
      untrusted: { name: json.nick ?? null }, ...(withReply ? { message: json } : {}),
    });
  }

  /**
   * Reactions that changed (WISP 400 § Reactions): `message.reaction` in a chat, `group.reaction` in a group, one per
   * person and number; `emoji` "" when one was taken back. Kept apart from the messages' own seen set.
   */
  private reactions(chat: string, group: string | null, messages: readonly StoredMessage[], quiet: boolean): void {
    const key = `reactions:${chat}`, known = this.seenOf(key);
    const changes: [string, string | null][] = [];
    const cutoff = this.now() - SEEN_KEEP_MS;
    for (const message of messages) for (const [by, r] of Object.entries(message.reactions ?? {})) {
      const id = `${message.id}|${by}`, value = String(r.n), note = known.get(id);
      const before = note === undefined ? undefined : stateIn(note);
      if (before === value) {
        // From before notes carried their time: it gets it now.
        if (timeIn(note!) === undefined) { const noted = noteOf(value, r.at); known.set(id, noted); changes.push([id, noted]); }
        continue;
      }
      // Its note dropped (`SEEN_KEEP_MS`), and not made again since: no news.
      if (before === undefined && r.at < cutoff) continue;
      const noted = noteOf(value, r.at);
      known.set(id, noted);
      changes.push([id, noted]);
      // A reaction taken back before this process ever reported it says nothing.
      if (quiet || (before === undefined && !r.e)) continue;
      const fields = { messageId: message.id, by, emoji: r.e, removed: !r.e, mine: message.sender === "me" };
      if (group) this.emit("group.reaction", `group.reaction:${group}:${message.id}:${by}:${r.n}`, { group, ...fields });
      else this.emit("message.reaction", `message.reaction:${chat}:${message.id}:${by}:${r.n}`, { chat, ...fields });
    }
    if (changes.length) this.persist(key, changes);
  }

  /**
   * Relaxed: nobody waits for it, and a note lost to a power cut is made again from the history at the next start
   * (its event is then reported a second time, as after a crash between a message's row and its note). A disk sync
   * for each one held the whole daemon for milliseconds, three times per message sent.
   */
  private persist(chat: string, changes: [string, string | null][]): void {
    const tx = this.db.transaction(SEEN, "readwrite", { durability: "relaxed" });
    const store = tx.objectStore(SEEN);
    for (const [id, state] of changes) {
      if (state === null) store.delete([chat, id]);
      else store.put(state, [chat, id]);
    }
  }
}

function deliveryOf(message: StoredMessage): string {
  return message.sender === "peer" ? "received" : message.delivery ?? "sent";
}

/** What a received button press adds to its delivery in the seen set (`received+p`): it is reported once. */
const PRESSED = "+p";
/** What a group message that mentions me adds (`received+m`): a mention learned late is reported once. */
const MENTIONED = "+m";
/** The seen set's own notes: whether it notes mentions (sets from before `+m` do not). */
const FORMAT = "format:";
const MENTIONS_NOTED = "mentions";
/** The seen set's mark that its notes carry their time. */
const AGES_NOTED = "ages";
/** The seen set's notes of the transfers seen under way whose end was not told yet, by file id. */
const UNDERWAY = "files:";
/** What a chat's note of a proof received (`said`, `identity:<proof>`) holds once the proof left its list, then the time. */
const LEFT = "left@";

/** How `EventHub.perChat` reads a chat's or group's history when it catches it up, as the baseline does. */
export interface ChatReads {
  /** Its newest page, as the engine's start read it, while its history has not changed since; else null. */
  newest(chat: string): Promise<{ messages: readonly StoredMessage[]; more: boolean } | null>;
  whole(chat: string): Promise<readonly StoredMessage[]>;
  /** Its file rows, read when a file event needs a message the page did not hold. */
  files(chat: string): Promise<readonly StoredMessage[]>;
}

/**
 * A note: what the seen set keeps of a message (or a reaction's number), then `@` and the time of its last activity in
 * base 36 (`received+p#e2@mg3k1x2a`), by which `sweep` drops it. A note from before has no time. A message of mine whose
 * delivery changed ends with its passes (`sent@mg3k1x2a!4.b`): `!`, how many changes, `.` and the deliveries it was in.
 */
const noteOf = (state: string, at: number, passes?: Passes): string =>
  `${state}@${Math.max(0, Math.floor(at)).toString(36)}${passes?.count ? `!${passes.count}.${passes.been.toString(36)}` : ""}`;
/**
 * A message's delivery changes (`count`) and the deliveries it was in (`been`, a bit per `DELIVERIES`). A delivery it
 * comes back to (sent again after its contact went away before the receipt; failed again after a retry) is reported
 * with its count in its id: with the id of its first time, a listener that dedupes on it dropped it, and held the
 * message as still on its way.
 */
interface Passes { count: number; been: number }
const DELIVERIES = ["sending", "sent", "queued", "waiting", "held", "delivered", "failed"];
const deliveryBit = (delivery: string) => { const at = DELIVERIES.indexOf(delivery); return 1 << (at === -1 ? DELIVERIES.length : at); };
function passesIn(note: string | undefined, delivery: string | undefined): Passes {
  const mark = note?.lastIndexOf("!") ?? -1;
  if (mark === -1) return { count: 0, been: delivery === undefined ? 0 : deliveryBit(delivery) };
  const [count, been] = note!.slice(mark + 1).split(".");
  return { count: Number(count) || 0, been: parseInt(been ?? "", 36) || 0 };
}
function stateIn(note: string): string {
  const at = note.lastIndexOf("@");
  return at === -1 ? note : note.slice(0, at);
}
function timeIn(note: string): number | undefined {
  const at = note.lastIndexOf("@");
  return at === -1 ? undefined : parseInt(note.slice(at + 1), 36);
}
/**
 * When a message came here: its place (a received row's is when it was stored here), or for a group's line, whose place
 * is its commit's moment, when this device stored it (`heardAt`; absent on lines stored before it).
 */
function cameAt(message: StoredMessage): number {
  return Math.max(message.timestamp, message.heardAt ?? 0);
}
/** When an edit came here: a contact's or member's is dated by their clock (`at`), and taken here at `heardAt`. */
function editedAt(edit: NonNullable<StoredMessage["edit"]>): number {
  return Math.max(edit.at, edit.heardAt ?? 0);
}
/** The last time a message changed here: it came, it was edited, someone reacted. */
function activityOf(message: StoredMessage): number {
  let at = Math.max(cameAt(message), message.edit ? editedAt(message.edit) : 0);
  for (const r of Object.values(message.reactions ?? {})) at = Math.max(at, r.at ?? 0);
  return at;
}
/** A message that will not change by itself any more: received, or mine and delivered. */
function settled(state: string): boolean {
  const delivery = splitState(state)[0].split("+")[0];
  return delivery === "received" || delivery === "delivered";
}

/**
 * What the seen set keeps of a message: its delivery (`+p` once a press on a message of mine was reported, `+m` once a
 * group message's mention of me was), and its edit number once edited (`sent#e3`, `received+p+m#e2`).
 */
function stateOf(message: StoredMessage): string {
  const peer = message.sender === "peer";
  const delivery = deliveryOf(message) + (peer && message.press ? PRESSED : "") + (peer && message.mentioned && message.linkId.startsWith("group:") ? MENTIONED : "");
  return message.edit ? `${delivery}#e${message.edit.seq}` : delivery;
}
const flagsOf = (state: string): string[] => splitState(state)[0].split("+").slice(1).map((flag) => "+" + flag);
const pressedIn = (state: string): boolean => flagsOf(state).includes(PRESSED);
const mentionedIn = (state: string): boolean => flagsOf(state).includes(MENTIONED);
/** The state with a flag added before its edit number. */
function withFlag(state: string, flag: string): string {
  const at = state.lastIndexOf("#e");
  return at === -1 ? state + flag : state.slice(0, at) + flag + state.slice(at);
}
function splitState(state: string): [string, number] {
  const at = state.lastIndexOf("#e");
  return at === -1 ? [state, 0] : [state.slice(0, at), Number(state.slice(at + 2)) || 0];
}

function chatShape(link: LinkView): ChatShape {
  const view = chatJson(link);
  return {
    // The engine's own stage, not the summary's (null once paired): `chat.pairing` says each step once, `live` when the
    // pairing gets there.
    stage: link.pairingProgress?.stage ?? null, live: view.live, transport: view.transport, name: view.name, typing: !!link.peerTyping,
    typingKind: link.peerTyping ? link.peerTypingKind ?? "typing" : "typing", typingStatus: link.peerTyping ? link.peerTypingStatus ?? null : null, pin: link.pin ?? null,
    peer: view.peer || null,
    // As `chat show` has them: a status reaching its `until` leaves the view (the engine draws it again then), so it
    // is a change to `status: null`.
    peerStatus: JSON.stringify([view.status, view.presence]),
  };
}

/** A `typing.started`'s word: the kind, and the contact's status line when it gave one (already cleaned). */
function typingFields(shape: ChatShape): { kind: string; status?: string } {
  return { kind: shape.typingKind, ...(shape.typingStatus ? { status: shape.typingStatus } : {}) };
}

function groupShape(group: GroupView): GroupShape {
  return { status: group.status ?? (group.invitation ? "invited" : null), members: group.members.map((m) => m.key).sort(),
    typing: Object.fromEntries((group.typing ?? []).map((t) => [t.key, { kind: t.kind ?? "typing", ...(t.status ? { status: t.status } : {}) }])), pin: group.pin ?? null };
}

/**
 * Who joined and who left between two of `groupShape`'s sorted member lists, in one walk of both: a state comes up to
 * every 50 ms, and a full community has 256 members, so a lookup of each key in the other list would cost each state
 * O(members²) per group though nothing changed.
 */
function membersDiff(before: readonly string[], after: readonly string[]): { joined: string[]; left: string[] } {
  const joined: string[] = [], left: string[] = [];
  let i = 0, j = 0;
  while (i < before.length || j < after.length) {
    if (j >= after.length || (i < before.length && before[i] < after[j])) left.push(before[i++]);
    else if (i >= before.length || after[j] < before[i]) joined.push(after[j++]);
    else { i++; j++; }
  }
  return { joined, left };
}

/**
 * The journal's whole lines within its last `JOURNAL_MAX_BYTES`, and its size: never the whole file as one string, so
 * a journal grown past what a string can hold (or a trim's bound) is still read, and in bounded time. Lines `forget`
 * blanked are left out.
 */
function journalTail(path: string): { lines: string[]; size: number } {
  const { bytes, start, size } = journalWindow(path);
  return { lines: bytes.toString("utf8", start).split("\n").filter((line) => line.trimStart()), size };
}

/** What `journalAfter` reads first from the journal's end; each read further back is twice the last. */
const REPLAY_CHUNK = 64 * 1024;
/** The bytes of a line's start that hold its seq (`seqAt`), and how they begin. */
const SEQ_PREFIX = 32;
const SEQ_START = Buffer.from('{"seq":');

/**
 * The journal's lines after `since`, within its last `JOURNAL_MAX_BYTES`, as `journalTail` gives them: its end is read
 * back in growing chunks, each line's seq taken from its `{"seq":N` start (as each event is written), until a line at or
 * before `since`; only what follows it is made into text. A line with no seq there (blanked by `forget`, torn) is passed
 * over and given, as `journalTail` gives it.
 */
function journalAfter(path: string, since: number): string[] {
  const fd = openSync(path, "r");
  const read = (from: number, to: number) => {
    const bytes = Buffer.alloc(to - from);
    let done = 0;
    while (done < bytes.length) {
      const n = readSync(fd, bytes, done, bytes.length - done, from + done);
      if (!n) break;
      done += n;
    }
    return bytes.subarray(0, done);
  };
  try {
    const size = fstatSync(fd).size;
    // From one byte before the cut, as `journalWindow` reads: a line that begins exactly at it is kept whole.
    const cut = Math.max(0, size - JOURNAL_MAX_BYTES - 1);
    // A cursor before the journal's first event (`listen --since 0`, `events`): all of it, with nothing to look for.
    if (cut === 0 && (seqAt(read(0, Math.min(size, SEQ_PREFIX)), 0) ?? -1) > since) return journalTail(path).lines;
    // Where the earliest line checked begins in the file: it and every line after it are past `since`, or have no seq.
    let after = size, found = false, from = size, chunk = REPLAY_CHUNK;
    // What was read, the earliest first. Each chunk reads the start of the one after it too: a line that begins near
    // its end has its seq there.
    const chunks: Buffer[] = [];
    while (from > cut && !found) {
      const next = Math.max(cut, from - chunk), bytes = read(next, Math.min(size, from + SEQ_PREFIX));
      chunks.unshift(bytes.subarray(0, Math.min(bytes.length, from - next)));
      for (let newline = bytes.lastIndexOf(0x0a, from - next - 1); newline !== -1; newline = newline > 0 ? bytes.lastIndexOf(0x0a, newline - 1) : -1) {
        const seq = seqAt(bytes, newline + 1);
        if (seq !== undefined && seq <= since) { found = true; break; }
        after = next + newline + 1;
      }
      // The file's first line, which no newline comes before. Past the window, the line it cut is not whole: left out.
      if (!found && next === 0 && (seqAt(bytes, 0) ?? Infinity) > since) after = 0;
      from = next;
      chunk *= 2;
    }
    const bytes = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
    return bytes.toString("utf8", after - from).split("\n").filter((line) => line.trimStart());
  } finally {
    closeSync(fd);
  }
}

/** The seq a journal line begins with (`{"seq":N,` or `{"seq":N}`), read from its first bytes, never made into text. */
function seqAt(bytes: Buffer, at: number): number | undefined {
  for (let i = 0; i < SEQ_START.length; i++) if (bytes[at + i] !== SEQ_START[i]) return undefined;
  let seq = 0, i = at + SEQ_START.length;
  const end = Math.min(bytes.length, at + SEQ_PREFIX);
  for (; i < end && bytes[i] >= 0x30 && bytes[i] <= 0x39; i++) seq = seq * 10 + bytes[i] - 0x30;
  return i > at + SEQ_START.length && (bytes[i] === 0x2c || bytes[i] === 0x7d) ? seq : undefined;
}

/**
 * What opening needs of the journal: its last seq, its number of lines (as `journalTail` counts them) and its size. The
 * lines are counted by their bytes and only the last whole one is made into text.
 */
function journalEnd(path: string): { seq: number; first: number | undefined; sealed: boolean; lines: number; size: number; tail: JournalTail | undefined } {
  const { bytes, start, size } = journalWindow(path);
  let lines = 0;
  for (let from = start; from < bytes.length;) {
    const end = bytes.indexOf(0x0a, from);
    const stop = end === -1 ? bytes.length : end;
    if (stop > from) lines++;
    from = stop + 1;
  }
  let first: number | undefined, sealed = false;
  for (let from = start; from < bytes.length && first === undefined;) {
    const end = bytes.indexOf(0x0a, from);
    const stop = end === -1 ? bytes.length : end;
    if (stop > from) {
      const line = bytes.toString("utf8", from, stop);
      first = firstSeq([line]);
      // Whether the journal is sealed (`EventHub.lineOf`): its first event says it for all.
      if (first !== undefined) sealed = typeof (JSON.parse(line) as { sealed?: unknown }).sealed === "string";
    }
    from = stop + 1;
  }
  let seq = 0, read = -1;
  for (let stop = bytes.length; stop > start;) {
    const from = Math.max(start, bytes.lastIndexOf(0x0a, stop - 1) + 1);
    if (from < stop) {
      try { seq = (JSON.parse(bytes.toString("utf8", from, stop)) as GhostlyEvent).seq; read = from; break; } catch { /* a torn last line */ }
    }
    stop = from - 1;
  }
  let tail: JournalTail | undefined;
  if (bytes.length > start && bytes[bytes.length - 1] !== 0x0a) {
    const from = Math.max(start, bytes.lastIndexOf(0x0a) + 1);
    // Only the start of a cut line is made into text, for the seq it names.
    tail = { at: size - bytes.length + from, whole: read === from, seq: seqAt(bytes, from) };
  }
  return { seq, first, sealed, lines, size, tail };
}

/** The journal's last line when it has no newline: where it begins, whether it is a whole event, and the seq it names. */
interface JournalTail { at: number; whole: boolean; seq: number | undefined }

/** The seq of the first of these lines that can be read. */
function firstSeq(lines: readonly string[]): number | undefined {
  for (const line of lines) {
    try { const { seq } = JSON.parse(line) as GhostlyEvent; if (typeof seq === "number") return seq; } catch { /* torn */ }
  }
  return undefined;
}

/**
 * The journal's dropped mark (`EventHub.dropped`) or its reserved one (`EventHub.reserved`), or undefined when there is
 * none (a journal from before it).
 */
function readDropped(path: string): number | undefined {
  try {
    const seq = Number(readFileSync(path, "utf8").trim());
    return Number.isSafeInteger(seq) && seq >= 0 ? seq : undefined;
  } catch { return undefined; }
}

/**
 * Writes a mark over the one there, as a line of fixed width (`000…0042`, which `readDropped` reads, v1.10's too): a
 * rewrite never grows the file past its first block, so a full disk takes it, and one cut short leaves the new mark's
 * first digits before the old one's last, never a number below the old one when the mark grows. `create`: a file that
 * is not there is made (a first start).
 */
function writeMark(path: string, seq: number, create: boolean): void {
  const line = Buffer.from(String(seq).padStart(19, "0") + "\n");
  let fd: number;
  try { fd = openSync(path, "r+"); } catch (error) {
    if (!create || (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    fd = openSync(path, "wx", 0o600);
  }
  try {
    for (let at = 0; at < line.length;) at += writeSync(fd, line, at, line.length - at, at);
  } finally {
    closeSync(fd);
  }
}

/**
 * Appends a line whole or not at all: what a full disk took of it is cut back (as the store's journal does), so the
 * next line, once there is room, starts a line of its own instead of making one no reader can parse with it. Returns
 * where the line begins in the file.
 */
function appendWhole(path: string, line: Buffer): number {
  const fd = openSync(path, "a", 0o600);
  let whole = -1;
  try {
    whole = fstatSync(fd).size;
    for (let at = 0; at < line.length;) at += writeSync(fd, line, at);
  } catch (error) {
    if (whole >= 0) try { ftruncateSync(fd, whole); } catch { /* the next start cuts it (`open`) */ }
    throw error;
  } finally {
    closeSync(fd);
  }
  return whole;
}

/** What a sealed journal line's event is bound to, with its seq (`EventHub.lineOf`). */
const SEALED_LINE = "ghostly-events/line/1\n";

/**
 * The ids an event is of, as `forget`'s callers tell what is removed: its chat, its group, its message (`messageId`,
 * `message.id`), the reply that pressed it (`replyId`) and the message it quotes (`message.replyTo.id`).
 */
function namedIn(event: GhostlyEvent): string[] {
  const message = event.message as { id?: unknown; replyTo?: { id?: unknown } } | undefined;
  return [event.chat, event.group, event.messageId, event.replyId, message?.id, message?.replyTo?.id].filter((id): id is string => typeof id === "string");
}

/** The keys whose values `namedIn` reads, as a journal line has them: `id` stands for `message.id` and its quote's. */
const NAMING_KEYS = ['"chat":', '"group":', '"messageId":', '"replyId":', '"id":'].map((key) => Buffer.from(key));

/** FNV-1a of these bytes. */
function hashOf(bytes: Uint8Array, from = 0, to = bytes.length): number {
  let hash = 0x811c9dc5;
  for (let i = from; i < to; i++) hash = Math.imul(hash ^ bytes[i], 0x01000193);
  return hash >>> 0;
}

/** The hash of an id as a journal line writes it (quoted, escaped). */
const hashOfId = (id: string) => hashOf(Buffer.from(JSON.stringify(id)));

/** The bounds in `bytes` of each line from `start` on, its newline left out. */
function linesOf(bytes: Buffer, start: number): [number, number][] {
  const lines: [number, number][] = [];
  for (let from = start; from < bytes.length;) {
    const end = bytes.indexOf(10, from), to = end === -1 ? bytes.length : end;
    if (to > from) lines.push([from, to]);
    from = to + 1;
  }
  return lines;
}

/** The bounds in `bytes` of each line from `start` on that holds one of the needles, in their order, found in the bytes. */
function linesNaming(bytes: Buffer, start: number, needles: readonly string[]): [number, number][] {
  const lines = new Map<number, number>();
  for (const needle of needles) {
    for (let at = bytes.indexOf(needle, start); at !== -1;) {
      const from = Math.max(start, bytes.lastIndexOf(10, at) + 1), end = bytes.indexOf(10, at), to = end === -1 ? bytes.length : end;
      lines.set(from, to);
      at = end === -1 ? -1 : bytes.indexOf(needle, end + 1);
    }
  }
  return [...lines].sort(([a], [b]) => a - b);
}

/**
 * The bytes of the journal's last `JOURNAL_MAX_BYTES`, `start` where its first whole line begins in them, `at` where
 * they begin in the file, and its size. `lineAt`: where a line begins, read from there on when it is within them.
 */
function journalWindow(path: string, lineAt = 0): { bytes: Buffer; start: number; at: number; size: number } {
  const fd = openSync(path, "r");
  try {
    const size = fstatSync(fd).size;
    // From one byte before the cut, so a line that begins exactly at it is kept whole.
    const cut = Math.max(0, size - JOURNAL_MAX_BYTES - 1), from = Math.max(cut, lineAt);
    const buffer = Buffer.alloc(size - from);
    let read = 0;
    while (read < buffer.length) {
      const n = readSync(fd, buffer, read, buffer.length - read, from + read);
      if (!n) break;
      read += n;
    }
    const bytes = buffer.subarray(0, read);
    // The line cut by the window is not whole: it is left out.
    return { bytes, start: from > cut || from === 0 ? 0 : bytes.indexOf(10) + 1 || bytes.length, at: from, size };
  } finally {
    closeSync(fd);
  }
}
