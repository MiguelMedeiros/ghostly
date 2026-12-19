import { EDIT_BUFFER_MAX, EDIT_BUFFER_MS, EDIT_RATE_WINDOW_MS, EDIT_SEND_LIMIT, RateWindow, dhtEditId, type WireEdit } from "@ghostly/core";
import type { StoredMessage } from "../shared/types";
import { RESEND_POLICY, bootClock, type ResendPolicy } from "./outbox";
import { waitLeft } from "./clockWait";

/**
 * My edits on their way to the contact (WISP 400 § Edits), one chat's worth. What goes is always the latest version of
 * a message, read from its row: an edit made while an earlier one waits replaces it, so a bot rewriting a status never
 * queues old versions. It keeps the outbox's resend policy (the window, the attempts, the backoff) in a queue of its
 * own, since the outbox sends rows and an edited row was delivered long ago.
 *
 * An edit goes on a live session where both sides offer edit/1, or on the DHT floor to a contact whose app takes edits
 * there, at most `EDIT_SEND_LIMIT` per window; the rest wait for the window, a confirmation, or the next session. A
 * message that never left yet (`waiting`) carries its latest text when it goes, and its edit follows it.
 */
/**
 * A card that goes again live (`restore`, WISP 405 § Cards that went as text) goes at most once per this long: one a
 * reconnect owes many go in a trickle, not a burst. Two edit slots of the pace (10 in 10 s), so cards going again
 * take at most half of it and the author's live updates keep the rest; the CLI paces a card's own updates alike (2.5 s).
 */
export const CARD_RESTORE_GAP_MS = 2 * EDIT_RATE_WINDOW_MS / EDIT_SEND_LIMIT;

/** What makes a card the same card across messages: a new message may reuse a card's id, and the newest stands for it. */
const cardKey = (message: StoredMessage) => message.card && `${message.card.kind}\n${message.card.id}`;

/** A row of mine with an edit (or a removal) on its way to the contact. */
const waits = (m: StoredMessage) => m.sender === "me" && !!m.edit?.pending;

export interface EditQueueDeps {
  read(): Promise<StoredMessage[]>;
  /**
   * Rows by their ids, in the order asked, in one read (`db.getMessagesById`). With it the queue reads the chat's whole
   * history once per run (none when given a read already made, `learn`) to learn which rows have an edit on its way,
   * and from then on those rows alone: an edit costs what it does in a short chat, however long this one is.
   */
  rows?(ids: string[]): Promise<(StoredMessage | undefined)[]>;
  /** Says one edit of this message: an error when it could not go now (it is tried again later). */
  send(edit: WireEdit, message: StoredMessage): string | null | Promise<string | null>;
  /** The chat can carry edits now: live with edit/1 on both sides, or the DHT floor to a contact that takes them. */
  ready(): boolean;
  /** The contact confirmed the edit shown (or one after it), or it is given up on: the row is no longer pending. */
  settle(messageId: string, seq: number): Promise<void>;
  now?: () => number;
  /** The clocks the resend window counts on in a session, as the outbox's: default `performance.now()` and `bootClock()` (null: none). */
  monotonic?: () => number;
  boot?: (() => number) | null;
  policy?: Partial<ResendPolicy>;
  /** How long an edit sent now waits for its confirmation before it may go again (the DHT floor takes minutes). */
  receiptMs?: number | (() => number);
  restoreGapMs?: number;
}

export class EditQueue {
  private readonly pace: RateWindow;
  private readonly policy: ResendPolicy;
  private readonly now: () => number;
  private readonly monotonic: () => number;
  private readonly boot: (() => number) | undefined;
  /** The wall clock and the others as this queue began (`clock`). */
  private readonly origin: { wall: number; monotonic: number; boot?: number };
  /** Per message: when its pending edit (by `at`) is given up, in this session's time (`givenUp`). */
  private readonly deadlines = new Map<string, { at: number; until: number }>();
  /** Per message: an edit told in this session (`edited` with its `at`), and this session's time when it was made. */
  private readonly told = new Map<string, { at: number; session: number }>();
  /** Per message: the edit number last sent, when, and how many times that number went. */
  private sent = new Map<string, { seq: number; at: number; attempts: number; receiptMs: number }>();
  /** When a card that goes again last went (`CARD_RESTORE_GAP_MS`). */
  private restoredAt = -Infinity;
  /** The rows known to have an edit on its way, each with when it was last told (`edited`), by `tick`. */
  private readonly known = new Map<string, number>();
  /** Of the known rows read: each one's wire id, and the DHT floor id of the edit it last sent (`dhtEditId`). A receipt finds its row by them. */
  private readonly wires = new Map<string, string>();
  private readonly dhtIds = new Map<string, string>();
  private tick = 0;
  /** The chat's history was read for the rows with an edit on its way: `known` has them all from then on (`edited`). */
  private learnt = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private flushing: Promise<void> | null = null;
  private again = false;
  private stopped = false;

  constructor(private readonly deps: EditQueueDeps) {
    this.now = deps.now ?? Date.now;
    this.monotonic = deps.monotonic ?? (() => performance.now());
    this.boot = deps.boot === undefined ? bootClock() : deps.boot ?? undefined;
    this.origin = { wall: this.now(), monotonic: this.monotonic(), boot: this.boot?.() };
    this.policy = { ...RESEND_POLICY, ...deps.policy };
    this.pace = new RateWindow(EDIT_SEND_LIMIT, EDIT_RATE_WINDOW_MS, this.now);
  }

  /** The wall clock as this queue began plus the time that passed since, counting a suspend where a clock says so (`Outbox.clock`). */
  private session(): number {
    let passed = this.monotonic() - this.origin.monotonic;
    if (this.boot && this.origin.boot !== undefined) passed = Math.max(passed, this.boot() - this.origin.boot);
    return this.origin.wall + passed;
  }

  /**
   * Past the resend window: a window from when the edit was made, then counted on the session's own time. An edit
   * written in this session (`edited` with its `at`) was made when it was told, less its age on the wall clock then
   * (none for a fresh one); one first seen in storage is read off this session's clock (the wall clock as the queue
   * began plus the time that passed). Telling the queue again of an edit it holds (a delete here, a card look) keeps
   * its deadline. A clock set forward gave an edit up before it ever went, and one set back kept it pending for the
   * window plus the step, or, read off this session's clock, gave up an edit made after the step early.
   */
  private givenUp(message: StoredMessage): boolean {
    const at = message.edit!.at, now = this.session(), window = this.policy.windowMs;
    let held = this.deadlines.get(message.id);
    if (held?.at !== at) {
      const told = this.told.get(message.id);
      held = { at, until: told?.at === at ? told.session + window : now + Math.max(0, Math.min(window, at + window - now)) };
      this.deadlines.set(message.id, held);
    }
    return held.until <= now;
  }

  /**
   * Sends what waits, oldest edit first. `reopened`: a new session, so what the last one sent without a confirmation
   * goes again at once, with a fresh count of attempts.
   */
  flush({ reopened = false }: { reopened?: boolean } = {}): Promise<void> {
    if (reopened) this.reopened();
    if (this.flushing) { this.again = true; return this.flushing; }
    this.flushing = (async () => {
      try {
        do { this.again = false; await this.run(); } while (this.again && !this.stopped);
      } finally { this.flushing = null; }
    })();
    return this.flushing;
  }

  /**
   * A new session: what the last one sent without a confirmation may go again at once, with a fresh count of attempts.
   * Said once, as the session opens and before anything goes on it: said again later, it would send a second time what
   * this session already sent (two flushes of one opening, each starting over, sent a restored question's edit twice).
   * What it learnt stays: every edit of this run is told (`edited`), so the rows it knows are still all of them, and a
   * session that opened read the chat's whole history to find none (agents#2468). A new run learns them once.
   */
  reopened(): void {
    this.sent.clear();
  }

  /**
   * The chat's whole history as read elsewhere in this run (the start reads each chat once): the rows with an edit on
   * their way are known from it, so the first look reads those rows alone instead of the history again. Only with rows
   * read by their id; without, every look reads the history anyway. An edit made since that read is told (`edited`).
   */
  learn(history: readonly StoredMessage[]): void {
    if (!this.deps.rows) return;
    for (const m of history) if (waits(m)) {
      if (!this.known.has(m.id)) this.known.set(m.id, this.tick);
      if (m.wireId) this.wires.set(m.id, m.wireId);
    }
    this.learnt = true;
  }

  /** This row has an edit to send: the next look reads it. `at`: a new edit just written with that stamp (none: the same edit told again). */
  edited(id: string, at?: number): void {
    this.known.set(id, ++this.tick);
    if (at !== undefined) this.told.set(id, { at, session: this.session() - Math.max(0, Math.min(this.policy.windowMs, this.now() - at)) });  }

  /**
   * My rows with an edit on its way, by time. `all`: the chat's whole history, when it was read for them (no `row` to
   * read them by, or nothing learnt yet in this session). Otherwise the known rows (`only`: those of them) are read
   * alone, in one read, and one that waits no more is forgotten, unless it was told again while it was read.
   */
  private async pending(only?: string[]): Promise<{ rows: StoredMessage[]; all?: StoredMessage[] }> {
    const read = this.deps.rows;
    if (!read || !this.learnt) {
      const all = await this.deps.read(), rows = all.filter(waits);
      for (const m of rows) {
        if (!this.known.has(m.id)) this.known.set(m.id, this.tick);
        if (m.wireId) this.wires.set(m.id, m.wireId);
      }
      this.learnt = true;
      return { rows, all };
    }
    const asOf = this.tick, ids = only ?? [...this.known.keys()];
    const rows: StoredMessage[] = [];
    (ids.length ? await read(ids) : []).forEach((m, i) => {
      if (m && waits(m)) { rows.push(m); if (m.wireId) this.wires.set(m.id, m.wireId); }
      else if ((this.known.get(ids[i]) ?? 0) <= asOf) { this.known.delete(ids[i]); this.wires.delete(ids[i]); this.dhtIds.delete(ids[i]); this.deadlines.delete(ids[i]); this.told.delete(ids[i]); }
    });
    return { rows: rows.sort((a, b) => a.timestamp - b.timestamp) };
  }

  /**
   * The known rows a receipt may be for: the one `matches` finds among those read before, else those not read yet (none:
   * it names no edit on its way). Undefined: no rows to read them by, or nothing learnt yet, so all of them.
   */
  private candidates(ids: Map<string, string>, matches: (value: string) => boolean): string[] | undefined {
    if (!this.deps.rows || !this.learnt) return undefined;
    for (const [rowId, value] of ids) if (matches(value) && this.known.has(rowId)) return [rowId];
    return [...this.known.keys()].filter(rowId => !ids.has(rowId));
  }

  /** The contact confirmed edit `seq` of my message with this wire id. */
  async received(wireId: string, seq: number): Promise<void> {
    const row = (await this.pending(this.candidates(this.wires, id => id === wireId))).rows.find(m => m.wireId === wireId);
    if (!row?.edit?.pending || row.edit.seq > seq) return;
    this.sent.delete(row.id);
    this.deadlines.delete(row.id);
    await this.deps.settle(row.id, row.edit.seq);
  }

  /** The contact confirmed, on the DHT floor, the edit that went there under this id (`dhtEditId`). */
  async receivedOnDht(id: string): Promise<void> {
    const row = (await this.pending(this.candidates(this.dhtIds, sent => sent === id))).rows.find(m => m.wireId && dhtEditId(m.wireId, m.edit!.seq) === id);
    if (!row) return;
    this.sent.delete(row.id);
    this.deadlines.delete(row.id);
    await this.deps.settle(row.id, row.edit!.seq);
  }

  stop(): void {
    this.stopped = true;
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  private async run(): Promise<void> {
    // Nothing can go (a mailbox read while the contact is away): no row is read, what is given up is so at the next look.
    if (this.stopped || !this.deps.ready()) return;
    const now = this.now();
    // Edits not said yet first, oldest first; then those said without a confirmation: a resend never holds a new edit back.
    const said = (m: StoredMessage) => this.sent.get(m.id)?.seq === m.edit!.seq ? 1 : 0;
    const { rows, all } = await this.pending();
    const due = rows.filter(m => m.wireId).sort((a, b) => said(a) - said(b) || a.edit!.at - b.edit!.at);
    // The newest message of mine of each card: a card going again from an older one would show an older version. Only
    // a card going again asks, so only then is the history read for it.
    const newest = new Map<string, number>();
    if (due.some(m => m.edit!.restore)) for (const m of all ?? await this.deps.read()) { const key = m.sender === "me" && cardKey(m); if (key && m.timestamp > (newest.get(key) ?? -Infinity)) newest.set(key, m.timestamp); }
    const gap = this.deps.restoreGapMs ?? CARD_RESTORE_GAP_MS;
    let next = Infinity;
    for (const message of due) {
      const edit = message.edit!;
      // Past the resend window: given up on, as an unconfirmed message is.
      if (this.givenUp(message)) { this.sent.delete(message.id); this.deadlines.delete(message.id); await this.deps.settle(message.id, edit.seq); continue; }
      // A card going again that a newer message of the same card stands for now: dropped, not sent.
      if (edit.restore && message.timestamp < (newest.get(cardKey(message) || "") ?? -Infinity)) { this.sent.delete(message.id); this.deadlines.delete(message.id); await this.deps.settle(message.id, edit.seq); continue; }
      // Never sent yet: it goes with its latest text, and its edit after it.
      if (message.delivery === "waiting") continue;
      if (!this.deps.ready()) return;
      const last = this.sent.get(message.id);
      if (last?.seq === edit.seq) {
        if (last.attempts >= this.policy.maxAttempts) continue;
        const wait = this.policy.backoffMs[Math.min(last.attempts - 1, this.policy.backoffMs.length - 1)];
        const left = waitLeft(last.at, Math.max(wait, last.receiptMs), now);
        if (left > 0) { next = Math.min(next, now + left); continue; }
      }
      // Cards going again go one per gap; a live edit after them is not held back.
      const restoreLeft = edit.restore ? waitLeft(this.restoredAt, gap, now) : 0;
      if (restoreLeft > 0) { next = Math.min(next, now + restoreLeft); continue; }
      const pace = this.pace.wait();
      if (pace > 0) { next = Math.min(next, now + pace); break; }
      if (!this.pace.take()) break;
      const receiptMs = typeof this.deps.receiptMs === "function" ? this.deps.receiptMs() : this.deps.receiptMs ?? 20_000;
      // A removal of mine (WISP 400 § Delete for everyone) carries its fallback text alone.
      const error = await this.deps.send(message.removed ? { id: message.wireId!, e: edit.seq, ts: edit.at, m: message.text, rm: true }
        : { id: message.wireId!, e: edit.seq, ts: edit.at, m: message.text, ...(message.preview && { pv: message.preview }), ...(message.card && { sc: message.card }) }, message);
      // This one cannot go now (too long for the DHT, its message not confirmed yet): the others still may.
      if (error) continue;
      if (edit.restore) this.restoredAt = now;
      this.dhtIds.set(message.id, dhtEditId(message.wireId!, edit.seq));
      this.sent.set(message.id, { seq: edit.seq, at: now, attempts: (last?.seq === edit.seq ? last.attempts : 0) + 1, receiptMs });
      next = Math.min(next, now + receiptMs);
    }
    this.schedule(next);
  }

  private schedule(at: number): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (this.stopped || !Number.isFinite(at)) return;
    this.timer = setTimeout(() => { this.timer = undefined; void this.flush().catch(() => {}); }, Math.max(0, at - this.now()));
  }
}

/** A card's updates from someone else are applied (stored, shown) at most once per this long, per message. */
export const CARD_APPLY_GAP_MS = 1_000;

/**
 * Received status card updates, paced per message (WISP 405 · Status Cards): the first applies at once, the rest within
 * `CARD_APPLY_GAP_MS` wait, and only the highest edit number of them applies when the time is up. A sender that
 * ignores its own pace costs this side one write and one render a second per card, whatever it sends.
 */
export class CardEditPacer {
  private readonly slots = new Map<string, { last: number; e?: number; apply?: () => Promise<void>; timer?: ReturnType<typeof setTimeout> }>();
  /** Paced updates being written now, which `stop` waits for too. */
  private readonly writing = new Set<Promise<void>>();

  constructor(private readonly now: () => number = Date.now, private readonly gapMs = CARD_APPLY_GAP_MS) {}

  /** Applies edit `e` of the message under `key` now, or later with whatever higher edit comes meanwhile. */
  async take(key: string, e: number, apply: () => Promise<void>): Promise<void> {
    const slot = this.slots.get(key) ?? { last: 0 };
    this.slots.set(key, slot);
    const now = this.now();
    // The last one ahead of now (the clock set back): counted from now, or the card would wait until the clock caught up.
    if (slot.last > now) slot.last = now;
    const due = slot.last + this.gapMs - now;
    if (due <= 0 && !slot.timer) { slot.last = now; await apply(); return; }
    if (slot.e !== undefined && slot.e >= e) return;
    slot.e = e; slot.apply = apply;
    slot.timer ??= setTimeout(() => {
      const run = slot.apply;
      slot.timer = undefined; slot.apply = undefined; slot.e = undefined; slot.last = this.now();
      if (!run) return;
      const write = run().catch(() => {}).finally(() => { this.writing.delete(write); });
      this.writing.add(write);
    }, Math.max(0, due));
    // Kept small: a slot whose card went quiet is forgotten.
    if (this.slots.size > 512) for (const [k, s] of this.slots) { if (!s.timer) { this.slots.delete(k); break; } }
  }

  /**
   * The engine stops: an update still waiting for its time is applied now. The session or the contact counts it taken
   * already and hands no copy of it again, so dropped here the card would read as before for good. One being written
   * already is waited for too, so the database is not closed under it.
   */
  stop(): Promise<void> {
    const waiting: (() => Promise<void>)[] = [];
    for (const slot of this.slots.values()) {
      clearTimeout(slot.timer);
      if (slot.apply) waiting.push(slot.apply);
    }
    this.slots.clear();
    return Promise.allSettled([...this.writing, ...waiting.map(apply => apply())]).then(() => {});
  }
}

/**
 * The contact's edits of messages not here yet (an edit that overtook its message on another path), per chat: kept
 * `EDIT_BUFFER_MS` at most, the highest number per message, `EDIT_BUFFER_MAX` messages at most. Held in memory only, so
 * by default it counts on the monotonic clock: a device clock set back (an NTP step) would keep a held edit fresh, and
 * its slot taken, for the whole step on top of `EDIT_BUFFER_MS`.
 */
export class EditBuffer<T extends { id: string; e: number } = WireEdit> {
  private held = new Map<string, Map<string, { edit: T; until: number }>>();

  constructor(private readonly now: () => number = () => performance.now()) {}

  hold(linkId: string, edit: T): void {
    const now = this.now();
    const chat = this.held.get(linkId) ?? new Map<string, { edit: T; until: number }>();
    for (const [id, entry] of chat) if (entry.until <= now) chat.delete(id);
    const known = chat.get(edit.id);
    if (known && known.edit.e >= edit.e) return;
    if (!known && chat.size >= EDIT_BUFFER_MAX) chat.delete(chat.keys().next().value!);
    chat.set(edit.id, { edit, until: now + EDIT_BUFFER_MS });
    this.held.set(linkId, chat);
  }

  /** The edit held for this message, if it is still fresh; it is no longer held. */
  take(linkId: string, wireId: string): T | undefined {
    const chat = this.held.get(linkId), entry = chat?.get(wireId);
    if (!chat || !entry) return undefined;
    chat.delete(wireId);
    if (!chat.size) this.held.delete(linkId);
    return entry.until > this.now() ? entry.edit : undefined;
  }

  forget(linkId: string): void { this.held.delete(linkId); }
}
