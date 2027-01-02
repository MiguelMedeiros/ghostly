import type { StoredMessage } from "../shared/types";
import { NotSent } from "./notSent";

/**
 * `queued`: sent at least once, not confirmed, and sent again by itself — under the same id — as soon as
 * the chat can carry it. `failed`: no longer retried by itself; only the Retry button sends it again.
 */
export type Delivery = "sending" | "sent" | "queued" | "waiting" | "held" | "delivered" | "failed";
export interface OutboxStore {
  read(): Promise<StoredMessage[]>;
  /**
   * One message by its id, without reading the chat's history. Optional: without it a look at one message reads the
   * whole history and picks it out, which a chat with hundreds of messages queued did hundreds of times per check.
   */
  get?(id: string): Promise<StoredMessage | undefined>;
  /**
   * These messages by their ids, in one read (`db.getMessagesById`; undefined where none is). With it a look reads the
   * rows this outbox holds however many they are: a burst of texts a bot asked for at once read the chat's whole
   * history once per text past `KNOWN_ROWS`, 25 times for 40 texts (1.25 M rows at 50,000 messages).
   */
  getMany?(ids: string[]): Promise<(StoredMessage | undefined)[]>;
  /** `extra` also changes the path the message takes and its resend deadline (`resendUntil: undefined` clears it). */
  update(id: string, delivery: Delivery, error?: string, extra?: Partial<Pick<StoredMessage, "via" | "resendUntil">>): Promise<void>;
}

/**
 * When an unconfirmed message is sent again by itself (docs/wisps/PAIRED-CHAT-INCREMENT.md, "Automatic resend").
 * A resend is only ever attempted while the chat can carry the message, so waiting for an away contact costs nothing:
 * the window bounds how long it waits, the attempts bound how often a live contact that never confirms is asked again.
 */
export const RESEND_POLICY = {
  /** From the moment it was first queued; a manual Retry starts a new one. The same week a held item lasts. */
  windowMs: 7 * 24 * 60 * 60_000,
  /** Between checks while queued; the last one repeats. The chat coming back live skips the wait. */
  backoffMs: [5_000, 15_000, 30_000, 60_000, 120_000, 300_000],
  /** Sends of one message (the first included) without a receipt before it stops by itself. */
  maxAttempts: 8,
  /** Queued this long with the contact away, it is handed to store-and-forward when the chat allows it. */
  holdAfterMs: 60_000,
};
export type ResendPolicy = typeof RESEND_POLICY;

export interface Resender {
  /** The chat can carry this message now: a live link, or the DHT text path with nothing else awaiting its receipt. */
  ready(message: StoredMessage): boolean;
  /**
   * The path it would take now, recorded on the row so the receipt timeout and the bubble match it. It depends on the
   * chat, and on the message only through the path it has (`via`): a look asks once per path (`Outbox.mayGoAgain`).
   */
  via?(message: StoredMessage): StoredMessage["via"];
  /** The contact is away and store-and-forward can take it: hands it over and says so. */
  divert?(message: StoredMessage): Promise<boolean>;
  /**
   * A DHT text that expired unconfirmed: queued for the live link (true), or final (false, a DHT-only chat,
   * where queuing it would publish it again every few minutes for as long as the contact is away).
   */
  requeueExpired?(message: StoredMessage): boolean;
  /**
   * Sends a file (a voice note is one) that waits for the live link. It has its own sender, and goes in its place
   * among the texts that wait: this returns once it is said on the link (its offer, never its bytes), so a text
   * written after it goes after its bubble and does not wait for the transfer. `ready` says whether it can go.
   * `cancelled`: whether it was deleted here since (`Outbox.cancel`), asked after each wait of the send.
   */
  sendFile?(message: StoredMessage, cancelled: () => boolean): Promise<void>;
}

export { NotSent };

/** How long one turn of an outbox may hold the next one back: a send that never returns must not stop the chat. */
const TURN_MS = 30_000;
/** The newest messages deleted here an outbox keeps from going (`Outbox.cancel`); their rows are long gone by the oldest. */
const KEPT_CANCELLED = 1_000;
/**
 * How far past a whole window ahead a stored deadline may be before it counts as set by a clock that went back since
 * (`Outbox.pastDeadline`): the wall clock and the monotonic one drift apart a little in a session.
 */
const DEADLINE_SKEW_MS = 60_000;
/** The longest delay a timer keeps: past it (about 24.8 days) `setTimeout` fires at once, in Node and in browsers. */
const MAX_TIMER_MS = 2 ** 31 - 1;
/**
 * A clock in ms that keeps counting while the machine is suspended, where the platform has one apart from the wall
 * clock: Linux's boot time (`os.uptime()` reads `CLOCK_BOOTTIME`) for Node on Linux. Node's monotonic clock there
 * (`CLOCK_MONOTONIC`, what `performance.now()` reads) stands still in a suspend, so a session that slept and a wall
 * clock set forward looked the same to `Outbox.clock`. On macOS Node's monotonic clock counts sleep already, and a
 * browser or Android's WebView has no such clock: none there (`Outbox.clock` counts the time it ran).
 */
export function bootClock(): (() => number) | undefined {
  const host = (globalThis as { process?: { platform?: string; getBuiltinModule?: (id: string) => unknown } }).process;
  if (host?.platform !== "linux" || typeof host.getBuiltinModule !== "function") return undefined;
  const os = host.getBuiltinModule("node:os") as { uptime?: () => number } | undefined;
  const uptime = os?.uptime;
  if (typeof uptime !== "function") return undefined;
  return () => uptime() * 1000;
}

/** The most rows a new message's look reads one by one (`Outbox.look`), where the store cannot read them in one go. */
const KNOWN_ROWS = 16;
/**
 * How many steps may run one after the other before the event loop gets a turn of its own (`Outbox.breathe`): a step is
 * a turn begun with more asked for behind it, or a message handed to the link. A store that answers in a microtask (the
 * CLI's SQLite) ran a bot's burst of texts, and the look that sent a few hundred of them once the contact had room, as
 * one chain: a call on the same daemon went silent for its length, and so did the receipts and the other chats.
 */
const STEPS_PER_BREATH = 16;

/**
 * A text of mine, not handed to store-and-forward, and still to go: queued, or waiting for the chat to carry it. (A
 * file or a payment request that waits for the live session has no wire id, and its own sender.)
 */
const toGo = (m: StoredMessage) => m.sender === "me" && m.via !== "hold" && !!m.wireId && (m.delivery === "queued" || m.delivery === "waiting");
/** A file of mine that waits for the live link (its row has no wire id: the transfer has its own). */
const waitingFile = (m: StoredMessage) => m.sender === "me" && m.via !== "hold" && !m.wireId && !!m.file && m.delivery === "waiting";
const oldestFirst = (a: StoredMessage, b: StoredMessage) => a.timestamp - b.timestamp;

/** Durable message IDs survive retries. A lost receipt means unknown delivery, never a claim that the peer did
 * not receive the message: the receiver acknowledges a duplicate id without showing it twice, so an unconfirmed
 * message is sent again by itself while the chat can carry it, within `RESEND_POLICY`, then waits for Retry.
 *
 * What a chat's outbox hands its link goes oldest first. The contact's app places each message where it arrives
 * (WISP 400, requirement 10), so the order they are sent in is the order the contact reads them in, for good. A new
 * message, a link that came back, a receipt that freed the DHT path and each queued message's own timer all send, and
 * each of them took its turn while another was still between two steps: a message written later went out before one
 * written earlier, and the contact kept them that way. They now take turns (`turn`), and each turn sends what is
 * older first. Only a message the chat cannot carry (a long text while on the DHT) is passed by a later one.
 *
 * A link that closes takes its turn too (`disconnected`), and so does a receipt that never came. Both make a sent
 * message queued again, and both did it beside a look in progress: a link that dropped with a hundred texts
 * unconfirmed and came back within a second was looked at while half of them were between sent and queued, the look
 * passed those by and sent the later ones first. A look in progress when the link closes stops there: what it sent
 * on the old link may be lost, and the ones after them must not go on the new link before them. */
export class Outbox {
  /** Sent, awaiting a receipt. */
  private receipts = new Map<string, ReturnType<typeof setTimeout>>();
  /**
   * Queued: when it is looked at again, how far along the backoff, since when. `at` and `since` are on the monotonic
   * clock (`monotonic`): they live only in this session, and a step of the device clock must not move them. Read by the
   * wall clock, a clock set back an hour after a text was queued handed it to store-and-forward an hour late, not at
   * its first check past a minute (`holdAfterMs`). `wallSince`: the same moment by the wall clock (`waitedOut`).
   */
  private waiting = new Map<string, { timer?: ReturnType<typeof setTimeout>; at: number; step: number; since: number; wallSince: number }>();
  /**
   * Stored deadlines (`resendUntil`) found further ahead than a whole window after the device clock went back, each
   * with the deadline it is held to in this session: a window from when it was found so (`pastDeadline`).
   */
  private deadlines = new Map<string, { stored: number; until: number }>();
  private attempts = new Map<string, number>();
  private busy = new Set<string>();
  /**
   * Texts whose last send did not leave this device (`NotSent`) and had not gone before, by id, with their time: what
   * was written after one goes only once it has (`behindUnsent`), so the contact reads them in order.
   */
  private unsent = new Map<string, number>();
  /**
   * Texts found waiting behind an unsent one, with their time. While that one cannot go in a turn (`parkedBehind`), a
   * look does not read them: none of them can go before it, and each new text read every one of them again, 200 rows
   * per send with 200 waiting.
   */
  private behind = new Map<string, number>();
  /** The unsent texts this turn read and found still to go: read once per turn, not once per text behind them. */
  private stillUnsent = new Map<string, StoredMessage>();
  /** Unsent texts whose followers this turn's look did not read: they go at their own check, not in this turn. */
  private parked = new Set<string>();
  /** Still in flight when the look a reopened chat asked for began (`flush({ reopened })`): sent again once that send returns. */
  private reopenedWhileBusy = new Set<string>();
  /** The turns taken so far, one after the other (`turn`). */
  private line: Promise<void> = Promise.resolve();
  /** Turns asked for that have not begun, and the steps run in a row since the event loop last had a turn (`breathe`). */
  private asked = 0;
  private inARow = 0;
  /** A bare look (`flush()`) waiting for its turn and not begun yet: it reads the chat as it is then, so another one asked meanwhile is the same. */
  private lookAhead?: Promise<void>;
  /** How many times the chat reopened, and the count each message last went out under: one sent since is on the new link. */
  private opened = 0;
  private sentUnder = new Map<string, number>();
  /** How many times the link closed with something unconfirmed on it, and the count when the turn in progress began. */
  private closed = 0;
  private began = 0;
  /** The link closed and what was unconfirmed on it is not queued again yet: the next turn does it first. */
  private dropped = false;
  /** Sends asked for (`transmit`) whose turn is not over, each counted from the moment its row began to be stored. */
  private transmits = 0;
  /** Those sends' message ids, each with how many of them name it (a Retry may be asked for while it goes). */
  private onTheirWay = new Map<string, number>();
  /**
   * The time each of those was written at (its row's `timestamp`, which never changes), once a look read its row: a new
   * message's look reads only the ones written before it (`look`). Each text of a bot's burst read every text asked
   * for after it, about n² rows for n texts.
   */
  private stamps = new Map<string, number>();
  /**
   * Each message awaiting its receipt as it was handed to `send` (`track`): a look reads one again only when it may
   * send it again (`mayGoAgain`). Each text of a burst read every text before it still awaiting its receipt.
   */
  private sentAs = new Map<string, StoredMessage>();
  /**
   * Rows of mine being stored by someone else (`storing`), and a count moved at each one's start and end: the last
   * look at the chat that found nothing of mine to go that this outbox did not know of was at `seen`.
   */
  private writes = 0;
  private stamp = 0;
  private seen = -1;
  /** How many looks at the chat (`held`) began, and how many are over: a row marked waiting meanwhile may not be in one. */
  private looks = 0;
  private looked = 0;
  private stopped = false;
  /**
   * Messages deleted here (`cancel`): never handed to `send`, whatever a look in progress read of them. A look reads a
   * row, then marks it and sends what it read: a Cancel sending in between deleted the row and the text went anyway.
   */
  private cancelled = new Set<string>();
  /** Handed to `send` and not back yet, each with whether it was waiting (it had not left this device) when its send began. */
  private handed = new Map<string, boolean>();
  private readonly resender: Resender;
  private readonly policy: ResendPolicy;
  private readonly now: () => number;
  private readonly monotonic: () => number;
  /** A clock that counts a suspend (`bootClock`), where the platform has one. */
  private readonly boot?: () => number;
  /** The wall, monotonic and boot clocks when this outbox began: `clock` counts on from there. */
  private readonly origin: { wall: number; monotonic: number; boot?: number };
  /** How far the clock of the device the profile moved from ran ahead of this one's, in the first run after the move (`moved`). */
  private readonly clockAhead?: number;
  constructor(private store: OutboxStore,
    private send: (message: StoredMessage) => Promise<string | null | NotSent>,
    private timeoutMs: number | ((message: StoredMessage) => number) = 20_000,
    private pendingUntil?: (message: StoredMessage) => number | undefined,
    options: {
      resender?: Resender; policy?: Partial<ResendPolicy>; now?: () => number; monotonic?: () => number;
      /** Default `bootClock()`; null: none. */
      boot?: (() => number) | null;
      /** The first run after a move: how far the old device's clock ran ahead of this one's (ms). */
      clockAhead?: number;
    } = {}) {
    this.resender = options.resender ?? { ready: () => true };
    this.policy = { ...RESEND_POLICY, ...options.policy };
    this.now = options.now ?? Date.now;
    this.monotonic = options.monotonic ?? (() => performance.now());
    this.boot = options.boot === undefined ? bootClock() : options.boot ?? undefined;
    this.origin = { wall: this.now(), monotonic: this.monotonic(), boot: this.boot?.() };
    if (options.clockAhead) this.clockAhead = options.clockAhead;
  }

  /**
   * A deadline the old device's clock stamped, as this clock reads it: in the first run after a move to a device whose
   * clock ran ahead, the gap between the two clocks was taken for time that passed, and 8 days ahead failed every text
   * still waiting to go at once. Never more than a window from now, as `pastDeadline` holds one.
   */
  private moved(stamped: number): number {
    return this.clockAhead ? Math.min(stamped - this.clockAhead, this.now() + this.policy.windowMs) : stamped;
  }

  /**
   * The time a stored deadline (`resendUntil`, set by the wall clock) is judged by: the wall clock, never ahead of the
   * time that passed since this session began. A clock set forward 8 days failed every queued text at its next check,
   * as not confirmed within 7 days, a few seconds after it was written. The time that passed counts a suspend where a
   * clock says so (`bootClock`): a laptop asleep 9 days fails a text queued before at its first check after the wake,
   * where it went on a week of the machine awake. Elsewhere it is the time the session ran.
   */
  private clock(): number {
    let passed = this.monotonic() - this.origin.monotonic;
    if (this.boot && this.origin.boot !== undefined) passed = Math.max(passed, this.boot() - this.origin.boot);
    return Math.min(this.now(), this.origin.wall + passed);
  }

  /**
   * Queued a minute (`holdAfterMs`), so it may be handed to store-and-forward: by the monotonic clock or by the wall
   * clock, whichever counts more. A clock set back must not delay it (the monotonic clock counts), and a suspend must
   * not either: on Linux and Android the monotonic clock stands still in one, and a text queued before a night asleep
   * waited out its minute again after the wake. A clock set forward hands it over at its next check: harmless, a text to
   * an away contact goes there anyway.
   */
  private waitedOut(wait: { since: number; wallSince: number }): boolean {
    return Math.max(this.monotonic() - wait.since, this.now() - wait.wallSince) >= this.policy.holdAfterMs;
  }

  /**
   * Its window to go is over (`resendUntil`, by `clock`). A deadline further ahead than a whole window was set before
   * the device clock went back: it counts a window from the moment it is found so, as `DhtDelivery` bounds its times,
   * not for as long as the clock went back. The row keeps what was stored.
   */
  private pastDeadline(message: StoredMessage): boolean {
    const stored = message.resendUntil;
    if (stored === undefined) return false;
    const now = this.clock(), held = this.deadlines.get(message.id);
    let until = held?.stored === stored ? held.until : stored;
    if (until > now + this.policy.windowMs + DEADLINE_SKEW_MS) until = now + this.policy.windowMs;
    if (until !== stored) this.deadlines.set(message.id, { stored, until }); else this.deadlines.delete(message.id);
    return until <= now;
  }

  /** `messages`: the chat's history as the caller just read it (a start has), so it is not read a second time. */
  async recover(messages?: StoredMessage[]): Promise<void> {
    // A row stored by someone else while this read was on its way may not be in it.
    const at = this.writes ? undefined : this.stamp;
    for (let message of messages ?? await this.store.read()) {
      // Held items have their own durable queue and are picked up by the store-and-forward engine.
      if (message.via === "hold" || message.sender !== "me") continue;
      // The first run after a move: a deadline the old device's clock stamped is stored as this clock reads it, once,
      // so a later start reads it the same way.
      const stamped = message.resendUntil, delivery = message.delivery;
      if (stamped !== undefined && (delivery === "queued" || delivery === "waiting") && this.moved(stamped) !== stamped) {
        message = { ...message, resendUntil: this.moved(stamped) };
        await this.store.update(message.id, delivery, message.deliveryError, { resendUntil: message.resendUntil });
      }
      if (message.delivery === "queued") { await this.queue(message, message.deliveryError ?? "Not confirmed yet."); continue; }
      if (message.delivery === "waiting") { this.schedule(message.id); continue; }
      if (message.delivery !== "sending" && message.delivery !== "sent") continue;
      const pending = this.pendingUntil?.(message), until = pending && this.moved(pending);
      if (until && until > this.now()) {
        // A row already sent as it would be (a start finds them so while the contact is away) is not written again, as
        // `queue` leaves a queued one: on the engine a write marks the chat's history changed, and the CLI host's start
        // then read the chat whole.
        if (message.delivery !== "sent" || message.deliveryError !== undefined) await this.store.update(message.id, "sent");
        // The deadline was stamped by the clock as it was then. One further ahead than a receipt is ever awaited was set
        // before the clock went back (an NTP step, a wrong date set right): it counts one window from now, as the DHT
        // path counts its own copy (`DhtDelivery.clock()`), not for as long as the clock went back.
        this.track(message.id, Math.min(until - this.now(), this.receiptWindow(message)), message);
      } else if (until !== undefined) await this.expired(message);
      else await this.queue(message, "Not confirmed before the app closed. It is sent again, under the same ID, once your contact is reachable.");
    }
    // Everything of mine still to go is held now (queued, waiting or awaiting a receipt): a session that opens, and the
    // first text sent, read those rows by id, not the chat's history again (agents#2468).
    if (at !== undefined && !this.stopped) this.seen = at;
  }

  /**
   * One at a time, in the order asked: `run` starts when the turns before it are over. A turn that takes longer than
   * `TURN_MS` no longer holds the next one back. Its `TURN_MS` counts from when it begins, not from when it was
   * queued: counted from the queueing, every turn queued behind a slow one was past its time when its turn came, and
   * they all started at once (45 whole-chat reads together after a link drop, the heap past 1 GB: agents#1693).
   */
  private turn<T>(run: () => Promise<T>): Promise<T> {
    const before = this.line;
    this.asked++;
    const result = before.then(async () => {
      // Others wait behind this one: it is a step of a burst (`breathe`). None: the run of steps is over.
      if (--this.asked) { const pause = this.breathe(); if (pause) await pause; } else this.inARow = 0;
      // A link that closed since: what was unconfirmed on it is queued again before anything else goes.
      if (this.dropped) { this.dropped = false; await this.requeueUnconfirmed(); }
      this.began = this.closed;
      this.stillUnsent.clear();
      this.parked.clear();
      return run();
    });
    this.line = before.then(() => new Promise<void>(next => {
      const timer = setTimeout(next, TURN_MS);
      void result.then(() => {}, () => {}).then(() => { clearTimeout(timer); next(); });
    }));
    return result;
  }

  /**
   * Every few steps in a row (`STEPS_PER_BREATH`), the event loop runs before the next one: timers, receipts, the other
   * chats. Undefined while it need not: nothing is awaited, so a step between two others keeps its place among them.
   */
  private breathe(): Promise<void> | undefined {
    if (++this.inARow < STEPS_PER_BREATH) return undefined;
    this.inARow = 0;
    return new Promise<void>(resume => setTimeout(resume, 0));
  }

  /** The link has not closed since this turn began: what the turn sends goes on the link the turn looked at. */
  private get sameLink(): boolean { return !this.stopped && this.closed === this.began; }

  /** A check is scheduled for something queued or waiting: one that went out keeps its `waiting` entry (its backoff step), not its timer. */
  private get scheduled(): boolean {
    for (const wait of this.waiting.values()) if (wait.timer) return true;
    return false;
  }

  /**
   * The message is deleted here (Cancel sending, a delete, a delete for everyone): from now on it never goes, and
   * nothing of it is retried. A send already handed to the link cannot be called back: true when that send is of a text
   * that was waiting (it had not left this device), so the caller, who meant it never to leave, removes it from the
   * contact too. No row is read: the answer is what this outbox is doing with it right now.
   */
  cancel(id: string): boolean {
    this.cancelled.delete(id);
    this.cancelled.add(id);
    if (this.cancelled.size > KEPT_CANCELLED) this.cancelled.delete(this.cancelled.values().next().value!);
    this.clear(id);
    this.forget(id);
    return this.handed.get(id) === true;
  }

  /** One message as stored now: by its id when the store can, else picked out of the chat's history. */
  private async one(id: string): Promise<StoredMessage | undefined> {
    return this.store.get ? this.store.get(id) : (await this.store.read()).find(m => m.id === id);
  }

  /** A new message a turn could not send (the link closed under it, or the ones before it still wait): it waits too. */
  private async waitsItsTurn(message: StoredMessage): Promise<void> {
    await this.store.update(message.id, "waiting", NotSent.BEHIND, { via: "datalink", resendUntil: message.resendUntil ?? this.now() + this.policy.windowMs });
    this.schedule(message.id);
    // Behind a text that has not left this device: a look while that one cannot go does not read it (`parkedBehind`).
    if (this.unsent.size) await this.behindUnsent(message);
  }

  /**
   * Sends one message. A new one goes after the ones written before it that still wait to go: those the chat can
   * carry go first, and if it then cannot carry this one (the DHT path took one of them), it waits its turn too.
   * `manual`: the Retry button — it goes now, with a new window and a fresh count of attempts. `storing`: its row's
   * write, still on its way: the message counts as on its way from now, so a send asked for meanwhile reads the chat.
   */
  transmit(id: string, { manual = false, storing }: { manual?: boolean; storing?: Promise<unknown> } = {}): Promise<void> {
    this.transmits++;
    this.onTheirWay.set(id, (this.onTheirWay.get(id) ?? 0) + 1);
    const over = () => {
      this.transmits--;
      const left = this.onTheirWay.get(id)! - 1;
      if (left) this.onTheirWay.set(id, left); else { this.onTheirWay.delete(id); this.stamps.delete(id); }
    };
    const go = () => this.turn(async () => {
      try { await this.transmitTurn(id, manual); } finally { over(); }
    });
    return storing ? storing.then(go, error => { over(); throw error; }) : go();
  }

  /**
   * A row of mine someone else stores that this outbox sends in its place (a file that waits for the live link): from
   * the moment its write begins until a look at the chat has seen it, a new message reads the chat to find it.
   */
  storing<T>(write: Promise<T>): Promise<T> {
    this.writes++;
    this.stamp++;
    return write.finally(() => { this.writes--; this.stamp++; });
  }

  /**
   * What was written before a new message and has not gone is what this outbox holds, queued, waiting, awaiting a
   * receipt or asked to go by another send on its way (`onTheirWay`): no row stored by someone else since the last look
   * at the chat that found nothing this outbox did not know of.
   */
  private get known(): boolean {
    return !this.writes && this.seen === this.stamp;
  }

  /**
   * Nothing written before a new message can still wait. Each text sent read and sorted the chat's whole history (220 ms
   * at 10,000 messages on the CLI's store) to find what this says.
   */
  private get alone(): boolean {
    return this.known && this.transmits === 1 && !this.waiting.size && !this.receipts.size;
  }

  /**
   * The rows a new message's look needs, itself among them: those this outbox holds, by id, where it knows them all.
   * A text sent before the last one's receipt came, or while one waits for an away contact, read the chat's whole
   * history on the page's thread (20,000 rows per send at 20,000 messages), and so did each of the texts a bot asked
   * for at the same time. Read one by one, past `KNOWN_ROWS` the history costs less; read in one go (`getMany`), they
   * are never more than the history. Of those awaiting a receipt it reads only the ones it may send again
   * (`mayGoAgain`), and a new message's look (`written`) only the sends on their way written before it (`stamps`).
   */
  private async look(id?: string, { written, opened }: { written?: boolean; opened?: number } = {}): Promise<StoredMessage[]> {
    if (!this.store.get || !this.known) return this.store.read();
    const { skip, parked } = await this.parkedBehind();
    const waiting = [...this.waiting.keys()].filter(known => known === id || !skip.has(known) || this.receipts.has(known) || this.onTheirWay.has(known));
    // Awaiting a receipt, it is taken up only to go again: on a link opened since it went, or a path other than its own.
    const paths = new Map<StoredMessage["via"], boolean>();
    const awaiting = [...this.receipts.keys()].filter(known => opened !== undefined || this.mayGoAgain(known, paths));
    // `written`: a new message's look, which takes up only what was written before it of the sends on their way. One
    // whose time is not known yet is read (and its time kept); if the new message's own time is not known either,
    // those known to be on their way are read once it is.
    const own = written && id !== undefined ? this.stamps.get(id) : undefined, ways: string[] = [], later: string[] = [];
    for (const way of this.onTheirWay.keys()) {
      const at = written ? this.stamps.get(way) : undefined;
      if (at === undefined || (own !== undefined && at <= own)) ways.push(way);
      else if (own === undefined) later.push(way);
    }
    const ids = new Set([...(id === undefined ? [] : [id]), ...waiting, ...awaiting, ...ways]);
    if (!this.store.getMany && ids.size + later.length > KNOWN_ROWS) return this.learn(await this.store.read());
    // Those it holds back stay where they are in this turn whatever the chat does meanwhile, so the ones behind them do too.
    if (waiting.length < this.waiting.size) for (const unsent of parked) this.parked.add(unsent);
    const rows = await this.rows([...ids]);
    if (later.length) {
      const at = id === undefined ? undefined : this.stamps.get(id);
      rows.push(...await this.rows(later.filter(way => at === undefined || !(this.stamps.get(way)! > at))));
    }
    return rows;
  }

  /** These rows of mine, by id, where there are. */
  private async rows(ids: string[]): Promise<StoredMessage[]> {
    if (!ids.length) return [];
    const rows = this.store.getMany ? await this.store.getMany(ids) : await Promise.all(ids.map(known => this.store.get!(known)));
    return this.learn(rows.filter((row): row is StoredMessage => !!row));
  }

  /** The time of each send on its way among these rows is kept (`stamps`). */
  private learn(rows: StoredMessage[]): StoredMessage[] {
    for (const row of rows) if (this.onTheirWay.has(row.id)) this.stamps.set(row.id, row.timestamp);
    return rows;
  }

  /**
   * A message awaiting its receipt that a look with no new link may send again (`due`): the chat's path now is not the
   * one it took. One not handed over by this outbox (no `sentAs`) is read whatever. `paths`: the answer for each path
   * a message took, asked once per look (`Resender.via` depends on the chat and on that path alone).
   */
  private mayGoAgain(id: string, paths: Map<StoredMessage["via"], boolean>): boolean {
    const sent = this.sentAs.get(id);
    if (!sent) return true;
    if (!this.resender.via) return false;
    let other = paths.get(sent.via);
    if (other === undefined) paths.set(sent.via, other = this.resender.via(sent) !== sent.via);
    return other;
  }

  /**
   * The texts no relay took, or that the chat cannot carry now (the contact's windows are full), that cannot go in this
   * turn: each waits for its own check to be published again (`attempt`), or for the look made when the chat can carry
   * it, and is still to go, within its window. What waits behind one of them (`behind`) cannot go in this turn either.
   */
  private async parkedBehind(): Promise<{ skip: Set<string>; parked: string[] }> {
    const skip = new Set<string>(), parked: string[] = [];
    if (!this.behind.size) return { skip, parked };
    let from = Infinity;
    for (const [id, timestamp] of this.unsent) {
      if (!this.waiting.get(id)?.timer || this.busy.has(id)) continue;
      const row = this.stillUnsent.get(id) ?? await this.one(id);
      if (!row || !toGo(row)) continue;
      this.stillUnsent.set(id, row);
      if (this.pastDeadline(row) || (this.resender.via?.(row) !== "pkarr" && this.resender.ready(row))) continue;
      parked.push(id);
      from = Math.min(from, timestamp);
    }
    for (const [id, timestamp] of this.behind) if (timestamp >= from && !parked.includes(id)) skip.add(id);
    return { skip, parked };
  }

  /**
   * What a look at the chat takes up comes from: the rows this outbox holds, by id, where it knows them all (`look`);
   * else the chat's whole history, which, when it shows nothing of mine to go that this outbox did not know of, says
   * so until the next row stored by someone else. A session that opened with nothing queued, nothing awaiting a
   * receipt and nothing waiting read the chat's whole history for nothing, twice (the link says it is open in two
   * ways): 600 ms of a daemon's time per reconnect at 10,000 messages (agents#2468).
   */
  private async held(id?: string, opened?: number): Promise<StoredMessage[]> {
    this.looks++;
    const at = this.writes ? undefined : this.stamp;
    try {
      const messages = await this.look(id, { opened });
      if (at !== undefined && !messages.some(m => this.unknown(m))) this.seen = at;
      return messages;
    } finally { this.looked++; }
  }

  /** A row of mine still to go that this outbox holds nothing of: only a look at the chat finds it. */
  private unknown(m: StoredMessage, id?: string): boolean {
    if (m.sender !== "me" || m.via === "hold" || m.id === id || this.busy.has(m.id) || this.receipts.has(m.id) || this.waiting.has(m.id)) return false;
    return toGo(m) || this.file(m) || (m.delivery === "sending" && !!m.wireId);
  }

  private async transmitTurn(id: string, manual: boolean): Promise<void> {
    if (manual || this.stopped || this.busy.has(id) || this.receipts.has(id)) return this.transmitNow(id, { manual });
    // The usual case: the chat's history is not read.
    if (this.alone) return this.transmitNow(id);
    // A look that began with no write of someone else's on its way, and found nothing of mine this outbox does not
    // know of: until the next such write, it says so for every send that comes alone.
    const at = this.writes ? undefined : this.stamp;
    const messages = await this.look(id, { written: true }), message = messages.find(m => m.id === id);
    if (at !== undefined && !messages.some(m => this.unknown(m, id))) this.seen = at;
    // Nothing before it waits: it goes as it was read, with no second look at the store.
    const before = message?.delivery === "sending" ? this.before(messages, message) : [];
    if (!before.length) return this.transmitNow(id, {}, message);
    const passed = await this.inOrder(before);
    if (this.stopped) return;
    if (this.sameLink && this.resender.ready({ ...message!, via: "datalink" })) {
      await this.catchUp(passed);
      if (this.sameLink) return this.transmitNow(id);
    }
    if (this.stopped) return;
    await this.waitsItsTurn(message!);
  }

  /** The messages written before a new one that have not gone yet, oldest first. */
  private before(messages: StoredMessage[], message: StoredMessage): StoredMessage[] {
    // Stored and about to go: its own turn comes after this one.
    const stored = (m: StoredMessage) => m.sender === "me" && m.via !== "hold" && m.delivery === "sending" && !!m.wireId && m.timestamp < message.timestamp && !this.receipts.has(m.id) && !this.busy.has(m.id);
    return [...this.due(messages.filter(m => m.id !== message.id && m.timestamp <= message.timestamp)), ...messages.filter(stored)].sort(oldestFirst);
  }

  /**
   * What a look at the chat takes up, oldest first: what is queued or waiting, and what was sent and still awaits its
   * receipt when the path it took is not the one the chat has now (it went on the DHT and the chat is live: it goes on
   * the link, before what was written after it) or when the chat reopened since (`opened`).
   */
  private due(messages: StoredMessage[], opened?: number): StoredMessage[] {
    const unconfirmed = (m: StoredMessage) => m.sender === "me" && m.via !== "hold" && m.delivery === "sent" && this.receipts.has(m.id);
    return messages.filter(m => !this.busy.has(m.id) && (toGo(m) || this.file(m) || (unconfirmed(m)
      && ((opened !== undefined && (this.sentUnder.get(m.id) ?? 0) < opened) || (!!this.resender.via && this.resender.via(m) !== m.via && this.resender.ready(m)))))).sort(oldestFirst);
  }

  /** Whether this chat's waiting files go through this outbox (`Resender.sendFile`). */
  get sendsFiles(): boolean { return !!this.resender.sendFile; }
  private file(message: StoredMessage): boolean { return this.sendsFiles && waitingFile(message); }

  /** A waiting file is said on the link, after the older messages passed by that can go now. False: the link cannot carry it. */
  private async fileGoes(message: StoredMessage, passed?: StoredMessage[]): Promise<boolean> {
    if (!this.resender.ready(message)) {
      // Its offer is on the DHT floor already, or cannot go there: only the live link takes it, and the link's opening
      // looks (`flush({ reopened })`). It is held with no check of its own: each one read the chat's whole history every
      // five minutes for as long as the contact was away, and could not send it (60 reads an hour for 10 such files).
      if (message.fileOnFloor) { this.holdUnchecked(message.id); return false; }
      // Not yet: it is looked at again as a queued text is, so a file alone in the chat does not wait for the next link.
      if (!this.waiting.get(message.id)?.timer) this.schedule(message.id);
      return false;
    }
    if (passed) await this.catchUp(passed);
    // The link closed under this look: it stays where it is, and keeps a check of its own (the one that brought it
    // here cleared its timer as it fired), so a link that comes back without a look at the chat does not leave it behind.
    if (!this.sameLink) { if (!this.stopped && !this.waiting.get(message.id)?.timer) this.schedule(message.id); return true; }
    // An older text has not left this device yet: the file's offer goes after it.
    if (await this.behindUnsent(message)) { if (!this.waiting.get(message.id)?.timer) this.schedule(message.id); return true; }
    if (this.cancelled.has(message.id)) { this.forget(message.id); return true; }
    await this.resender.sendFile!(message, () => this.cancelled.has(message.id)).catch(() => {});
    this.forget(message.id);
    // Its row may wait still (its offer went on the DHT floor, or the link closed): the next new message reads the chat.
    this.stamp++;
    return true;
  }

  /**
   * Looks at each message, oldest first: it goes if the chat can carry it. The ones the chat could not carry are
   * handed back, and asked once more at the moment a later one is found able to go (`catchUp`): a link says it is open
   * a moment before it carries text, and a look that began in that moment sent the later messages and left the first
   * ones behind.
   */
  private async inOrder(messages: StoredMessage[]): Promise<StoredMessage[]> {
    const passed: StoredMessage[] = [];
    for (const message of messages) {
      // The link closed under this look: the rest stays, and the look the next link asks for starts from the oldest.
      if (!this.sameLink) break;
      if (message.delivery === "sending") {
        await this.catchUp(passed);
        if (this.sameLink) await this.transmitNow(message.id); else if (!this.stopped) await this.waitsItsTurn(message);
        continue;
      }
      if (!(await (this.file(message) ? this.fileGoes(message, passed) : this.again(message, passed)))) passed.push(message);
    }
    return passed;
  }

  /** The messages passed by that the chat can carry by now go, oldest first; the others stay where they are. */
  private async catchUp(passed: StoredMessage[]): Promise<void> {
    for (let i = 0; i < passed.length && this.sameLink;) {
      if (!this.resender.ready(passed[i])) { i++; continue; }
      const [older] = passed.splice(i, 1);
      if (this.file(older)) await this.fileGoes(older); else await this.attempt(older.id);
      // Something was awaited: the ones before it are asked again.
      i = 0;
    }
  }

  /** `read`: the message's row, when it was read just now with nothing awaited since. */
  private async transmitNow(id: string, { manual = false }: { manual?: boolean } = {}, read?: StoredMessage): Promise<void> {
    if (this.stopped || this.busy.has(id) || this.receipts.has(id) || this.cancelled.has(id)) return;
    this.busy.add(id);
    let again: boolean, went = false;
    try {
      let message = read ?? await this.one(id);
      if (!message?.wireId || !message.delivery || message.delivery === "delivered") return;
      // An older text has not left this device yet: this one waits behind it, as it would behind one on its way. One
      // sent before stays queued (it may be out).
      if (!manual && await this.behindUnsent(message)) return await this.waitBehind(message);
      this.behind.delete(id);
      // Never sent before: a send that does not leave this device leaves it so.
      const unsentBefore = message.delivery === "waiting" || (message.delivery === "sending" && !this.attempts.get(id));
      const wait = this.waiting.get(id);
      if (wait?.timer) { clearTimeout(wait.timer); wait.timer = undefined; }
      if (manual) { this.attempts.delete(id); this.waiting.delete(id); }
      this.attempts.set(id, (this.attempts.get(id) ?? 0) + 1);
      const via = this.resender.via?.(message) ?? message.via, wasWaiting = message.delivery === "waiting";
      // Deleted here while its row was read: it is not marked, and it never goes.
      if (this.cancelled.has(id)) return this.forget(id);
      await this.store.update(id, "sending", undefined, { via, ...(manual ? { resendUntil: undefined } : {}) });
      message = { ...message, via, ...(manual ? { resendUntil: undefined } : {}) };
      if (this.stopped) { await this.queue({ ...message, delivery: "sending", deliveryError: undefined }, "Connection closed. Delivery is unconfirmed."); return; }
      // Deleted here while it was marked: the last moment it can still be kept from going (`cancel`).
      if (this.cancelled.has(id)) return this.forget(id);
      // Install before send: a fast receipt must be able to cancel it.
      this.track(id, typeof this.timeoutMs === "number" ? this.timeoutMs : this.timeoutMs(message), message);
      this.sentUnder.set(id, this.opened);
      this.handed.set(id, wasWaiting);
      let error: string | null | NotSent;
      try { error = await this.send(message); } finally { this.handed.delete(id); went = true; }
      // Deleted here while it went: its row is gone, or about to be, and nothing of it is written or retried.
      if (this.cancelled.has(id)) { this.clear(id); return this.forget(id); }
      if (!(error instanceof NotSent)) this.unsent.delete(id);
      if (error instanceof NotSent && unsentBefore) {
        this.clear(id);
        await this.notSent(id, error.reason);
      } else if (error) {
        this.clear(id);
        await this.requeue(id, error instanceof NotSent ? error.error : error);
      } else if (this.receipts.has(id)) await this.store.update(id, "sent");
    } catch (error) {
      this.unsent.delete(id);
      this.clear(id);
      await this.requeue(id, error instanceof Error ? error.message : "Sending failed");
    } finally { this.busy.delete(id); again = this.reopenedWhileBusy.delete(id); }
    // The chat went live while this send was on its way (on the DHT, or on a link that just closed): a reader that
    // is live now may not look at the DHT for minutes, so it goes again on the new link, under the same id.
    if (again) {
      const message = await this.one(id);
      if (message) await this.again(message);
    }
    // Handed to the link: a step of a run of sends, as a look sends what waited for the contact (`breathe`).
    if (went) { const pause = this.breathe(); if (pause) await pause; }
  }

  /**
   * A message the chat cannot carry yet (a second DHT text while one awaits its receipt, a long text on the
   * DHT): kept as `waiting`, and sent by itself, in order, once the chat can carry it. Never sent before, so
   * nothing about it is unconfirmed; it counts no attempt until it goes.
   */
  async wait(id: string, reason: string): Promise<void> {
    const looked = this.looked;
    const message = await this.one(id);
    if (!message || this.stopped) return;
    await this.store.update(id, "waiting", reason, { resendUntil: message.resendUntil ?? this.now() + this.policy.windowMs });
    this.schedule(id);
    // A look at the chat was in progress, or began, while its row was being marked (the chat reopened): it read the
    // rows this outbox held, without this one. It is looked at now, as that look would have, not at its first check.
    if (this.looks !== looked) void this.flush().catch(() => {});
  }

  async received(wireId: string): Promise<void> {
    const id = `me_${wireId}`;
    await this.store.update(id, "delivered");
    this.clear(id);
    this.forget(id);
    // The DHT path carries one text at a time: the next one may go now, if a check is scheduled for it. A receipt for
    // one of many messages sent on a link that came back used to read the chat's whole history, once per receipt, to
    // find nothing queued. What it could find has no timer and waits for the reopened look instead: a text sent on the
    // DHT that the live link could take (`due`), which goes when its DHT receipt expires (`DHT_MESSAGE_TTL`, about five
    // minutes, and a backoff step) if no look comes first.
    if (this.scheduled) void this.flush().catch(() => {});
  }

  /**
   * The chat can carry text again (its link came back, or the DHT path freed up): every queued message goes now,
   * oldest first. `reopened`: a new link, so what still awaits a receipt from the old one, or from the DHT, goes on it too
   * (a receipt on the link also ends the DHT's own retries). Bare, it looks only when a check is scheduled: a receipt,
   * and every read of the contact's DHT mailbox, call it.
   */
  flush({ reopened = false }: { reopened?: boolean } = {}): Promise<void> {
    if (this.stopped || (!reopened && !this.scheduled)) return Promise.resolve();
    // The receipts for n texts the reopened look sends come while it goes on, when the ones it has not reached yet
    // still have their timers: each queued a look of its own, n whole-chat reads behind it. One that has not begun
    // yet does for all of them.
    if (!reopened && this.lookAhead) return this.lookAhead;
    // What goes out from here on goes on the new link: a second look at the chat (the link says it is open in two
    // ways, a receipt comes) does not send it once more.
    const opened = reopened ? ++this.opened : undefined;
    const look = this.turn(async () => {
      if (!reopened && this.lookAhead === look) this.lookAhead = undefined;
      if (this.stopped) return;
      // A send still on its way goes again in this look, in its place: the look waits its turn behind it. One that
      // outlived its turn (`TURN_MS`) is not `sent` yet and this look passes it by: it goes again once it returns.
      if (reopened) for (const id of this.busy) this.reopenedWhileBusy.add(id);
      await this.inOrder(this.due(await this.held(undefined, opened), opened));
    });
    if (reopened) return look;
    this.lookAhead = look;
    // A turn that failed before the look began must not stand in for every look after it.
    const done = () => { if (this.lookAhead === look) this.lookAhead = undefined; };
    void look.then(done, done);
    return look;
  }

  /**
   * A queued message's check came due: the ones written before it that have not gone are looked at first. The checks
   * of n texts written to an away contact come due a few milliseconds apart, and each read the chat and looked at
   * every older text again: n²/2 reads at each backoff step. The first look now takes up every check due by the next
   * few seconds too (`backoffMs[0]`), and what was written before them, and gives each its next one: they come due
   * together from then on, and the others find theirs taken.
   */
  private async check(id: string): Promise<void> {
    if (this.stopped) return;
    // A look since its check came due took it up: it gave it the next one, or sent it. One this outbox no longer holds
    // (delivered, failed or handed over meanwhile) has nothing to check: a timer that fired during the look a contact
    // back to n queued texts began read the chat's whole history for each text that look had delivered.
    if (!this.waiting.has(id) || this.waiting.get(id)?.timer || this.receipts.has(id)) return;
    // The rows this outbox holds, by id, where it knows them all (`held`): a text waiting for an away contact read the
    // chat's whole history at each check and could not send it, 36 reads an hour for three texts (720,000 rows at
    // 20,000 messages) for as long as the contact stayed away.
    const messages = await this.held(id), message = messages.find(m => m.id === id);
    if (!message || !(toGo(message) || this.file(message))) { await this.attempt(id); return; }
    const soon = this.monotonic() + this.policy.backoffMs[0], taken: string[] = [];
    let until = message.timestamp;
    for (const m of messages) {
      const wait = this.waiting.get(m.id);
      if (m.id === id || !wait || this.busy.has(m.id) || !(toGo(m) || this.file(m)) || (wait.timer && wait.at > soon)) continue;
      // Taken up a little early: as if its timer had fired.
      if (wait.timer) { clearTimeout(wait.timer); wait.timer = undefined; wait.step++; }
      taken.push(m.id);
      if (m.timestamp > until) until = m.timestamp;
    }
    await this.inOrder(this.due(messages.filter(m => m.timestamp <= until)));
    // A look the link's closing cut short: the ones it did not reach keep a check of their own.
    for (const other of taken) {
      const wait = this.waiting.get(other);
      if (!this.stopped && wait && !wait.timer && !this.busy.has(other) && !this.receipts.has(other)) this.schedule(other);
    }
  }

  /**
   * As read by the look in progress, it still waits: the chat cannot carry it, and it is not due to fail or to be
   * handed to store-and-forward. Nothing acts on it, so it is not read again.
   */
  private waitsOn(message: StoredMessage): boolean {
    const wait = this.waiting.get(message.id);
    return !!wait && (message.delivery === "queued" || message.delivery === "waiting") && message.via !== "hold"
      && !this.pastDeadline(message) && !this.resender.ready(message)
      && !(this.resender.divert && this.waitedOut(wait));
  }

  /**
   * A queued or waiting message is looked at; one sent and awaiting its receipt goes again now, if the chat can carry
   * it. False when the chat could not carry it.
   */
  private async again(message: StoredMessage, passed?: StoredMessage[]): Promise<boolean> {
    if (message.sender !== "me" || message.via === "hold") return true;
    if (message.delivery === "queued" || message.delivery === "waiting") return this.attempt(message.id, passed, message);
    if (message.delivery !== "sent" || !this.receipts.has(message.id)) return true;
    this.clear(message.id);
    if (this.resender.ready(message)) { if (passed) await this.catchUp(passed); await this.transmitNow(message.id); return true; }
    await this.requeue(message.id, "Connection closed before receipt. Delivery is unconfirmed.");
    return false;
  }

  /**
   * The link closed: what awaits a receipt from it is queued again, in a turn of its own, so a look at the chat never
   * finds a message between sent and queued. A look in progress stops (`sameLink`).
   */
  disconnected(): Promise<void> {
    if (!this.receipts.size) return Promise.resolve();
    this.closed++;
    this.dropped = true;
    // The next turn does it as it begins, whichever comes first; this one makes sure there is one.
    return this.turn(async () => {});
  }

  private async requeueUnconfirmed(): Promise<void> {
    // Nothing awaits a receipt: the chat's history is not read (a stop reads none for a chat that sent nothing).
    if (!this.receipts.size) return;
    // Those rows by id: every stop and every closed link with a text still unconfirmed read the chat's whole history
    // for them (0.8 s at 100,000 messages on the CLI's store, at the end of each one-shot `send`).
    const asked = [...this.receipts.keys()];
    const rows = this.store.getMany ? await this.store.getMany(asked)
      : this.store.get && asked.length <= KNOWN_ROWS ? await Promise.all(asked.map(known => this.store.get!(known)))
      : await this.store.read().then(messages => asked.map(known => messages.find(m => m.id === known)));
    const read = new Map(asked.map((known, i) => [known, rows[i]]));
    for (const id of [...this.receipts.keys()]) {
      if ((read.has(id) ? read.get(id) : await this.one(id))?.via === "pkarr") {
        if (this.stopped) this.clear(id);
        continue;
      }
      this.clear(id);
      await this.requeue(id, "Connection closed before receipt. Delivery is unconfirmed.");
    }
  }
  async stop(): Promise<void> {
    this.stopped = true;
    this.reopenedWhileBusy.clear();
    for (const wait of this.waiting.values()) if (wait.timer) clearTimeout(wait.timer);
    this.waiting.clear();
    this.behind.clear();
    this.dropped = false;
    await this.requeueUnconfirmed();
  }

  /**
   * Looks at one queued message: sends it if the chat can carry it, hands it to store-and-forward, or waits more.
   * False when the chat could not carry it and it still waits. `passed`: older messages the chat could not carry a
   * moment ago, which go first if it can now. `read`: its row as the look in progress read it; while it still waits
   * (`waitsOn`) it is not read again, else a look at n waiting texts read each of them once more.
   */
  private async attempt(id: string, passed?: StoredMessage[], read?: StoredMessage): Promise<boolean> {
    if (this.stopped || this.busy.has(id)) return true;
    if (this.cancelled.has(id)) { this.forget(id); return true; }
    if (read && this.waitsOn(read)) { if (!this.waiting.get(id)?.timer) this.schedule(id); return false; }
    // The chat can carry it but an older text has not left this device: it waits behind that one as read, where it
    // was read again, sent to `transmitNow`, read there again with the unsent one, for each text waiting at each look.
    if (read?.wireId && this.unsent.size && !this.unsent.has(id) && !this.receipts.has(id) && (read.delivery === "queued" || read.delivery === "waiting")
      && read.via !== "hold" && !this.pastDeadline(read) && this.resender.ready(read)) {
      if (passed) await this.catchUp(passed);
      if (!this.busy.has(id) && await this.behindUnsent(read)) { await this.waitBehind(read); return true; }
    }
    const message = await this.one(id);
    if (!message || (message.delivery !== "queued" && message.delivery !== "waiting") || message.via === "hold") { this.forget(id); return true; }
    if (this.pastDeadline(message)) {
      if (message.delivery === "waiting") { this.forget(id); await this.store.update(id, "failed", `Your contact was not reachable within ${days(this.policy.windowMs)}. It was not sent; Retry sends it.`); }
      else await this.fail(id, `Not confirmed within ${days(this.policy.windowMs)}.`);
      return true;
    }
    const wait = this.waiting.get(id);
    // No relay took it a moment ago (`notSent`): on the DHT it goes again at its own check, not at each look before it.
    // Its failure changes the floor's view, and each change looks again: with texts waiting behind it, it went again at
    // once, about 70 refused PUTs a second, until the relays' budget was spent and it showed as sent. A live link takes
    // it at once.
    if (wait?.timer && this.unsent.has(id) && this.resender.via?.(message) === "pkarr") return false;
    // The look in progress left the ones behind it unread (`parkedBehind`): it waits for its check even if the chat changed meanwhile.
    if (this.parked.has(id)) { if (!wait?.timer) this.schedule(id); return false; }
    if (this.resender.ready(message)) { if (passed) await this.catchUp(passed); await this.transmitNow(id); return true; }
    if (this.resender.divert && wait && this.waitedOut(wait) && await this.resender.divert(message)) { this.forget(id); return true; }
    // A flush between two checks leaves the backoff where it was.
    if (!wait?.timer) this.schedule(id);
    return false;
  }

  /**
   * A send that did not leave this device, of a message that had not gone before: it waits again, as it did, and counts
   * no attempt. It keeps the path a new message's turn gives it (`waitsItsTurn`): it goes the way the chat can carry it.
   */
  private async notSent(id: string, reason: string): Promise<void> {
    const left = (this.attempts.get(id) ?? 1) - 1;
    if (left > 0) this.attempts.set(id, left); else this.attempts.delete(id);
    const message = await this.one(id);
    if (!message || message.delivery === "delivered") return;
    this.unsent.set(id, message.timestamp);
    await this.store.update(id, "waiting", reason, { via: "datalink", resendUntil: message.resendUntil ?? this.now() + this.policy.windowMs });
    if (!this.stopped) this.schedule(id);
  }

  /**
   * An older text of mine has not left this device (`unsent`) and still waits to go: this one must not go before it.
   * One cancelled meanwhile (its row gone) or gone another way (held, failed) holds nothing back any more.
   */
  private async behindUnsent(message: StoredMessage): Promise<boolean> {
    for (const [id, timestamp] of this.unsent) {
      if (id === message.id || timestamp > message.timestamp) continue;
      // Read once per turn: the texts behind it each read it again.
      const older = this.stillUnsent.get(id) ?? await this.one(id);
      if (older && toGo(older)) { this.stillUnsent.set(id, older); this.behind.set(message.id, message.timestamp); return true; }
      this.unsent.delete(id);
    }
    this.behind.delete(message.id);
    return false;
  }

  /** A message behind an unsent text: it waits as it did, and one that was about to go waits its turn. */
  private async waitBehind(message: StoredMessage): Promise<void> {
    if (message.delivery === "sending") await this.waitsItsTurn(message);
    else if (message.delivery !== "waiting") await this.queue(message, message.deliveryError ?? "Not confirmed yet.");
    else if (!this.waiting.get(message.id)?.timer) this.schedule(message.id);
  }

  /** After a failed attempt: queued again, unless its window or its attempts are spent. */
  private async requeue(id: string, reason: string): Promise<void> {
    const message = await this.one(id);
    if (message && message.delivery !== "delivered") await this.queue(message, reason);
  }

  private async queue(message: StoredMessage, reason: string): Promise<void> {
    const until = message.resendUntil ?? this.now() + this.policy.windowMs;
    const sent = this.attempts.get(message.id) ?? 0;
    if (this.pastDeadline({ ...message, resendUntil: until })) return this.fail(message.id, `${reason} Not confirmed within ${days(this.policy.windowMs)}.`);
    if (sent >= this.policy.maxAttempts) return this.fail(message.id, `${reason} Sent ${sent} times without a receipt.`);
    // A row already queued as it would be (a start finds them so) is not written again: on the engine a write marks
    // the chat's history changed, and the CLI host's start then read each such chat whole.
    if (message.delivery !== "queued" || message.deliveryError !== reason || message.resendUntil !== until)
      await this.store.update(message.id, "queued", reason, { resendUntil: until });
    if (!this.stopped) this.schedule(message.id);
  }

  /** The DHT path retried within its own budget until expiry: only the live link may take it from here. */
  private async expired(message: StoredMessage): Promise<void> {
    const reason = "No DHT receipt before it expired.";
    if (this.resender.requeueExpired?.(message)) await this.queue(message, `${reason} It goes again when the chat is live.`);
    else await this.fail(message.id, reason);
  }

  private async fail(id: string, reason: string): Promise<void> {
    this.forget(id);
    await this.store.update(id, "failed", `${reason} Your contact may have received it; Retry uses the same message ID, so it is never shown twice.`);
  }

  private schedule(id: string): void {
    if (this.cancelled.has(id)) return;
    const wait = this.waiting.get(id) ?? { step: 0, since: this.monotonic(), wallSince: this.now(), at: 0 };
    if (wait.timer) clearTimeout(wait.timer);
    const delay = this.policy.backoffMs[Math.min(wait.step, this.policy.backoffMs.length - 1)];
    wait.at = this.monotonic() + delay;
    wait.timer = setTimeout(() => { wait.timer = undefined; wait.step++; void this.turn(() => this.check(id)).catch(() => {}); }, delay);
    this.waiting.set(id, wait);
  }

  /** Held, so a look reads its row by id (`look`), with no timer: nothing but a look at the chat sends it. */
  private holdUnchecked(id: string): void {
    if (this.cancelled.has(id)) return;
    const wait = this.waiting.get(id);
    if (wait?.timer) { clearTimeout(wait.timer); wait.timer = undefined; }
    if (!wait) this.waiting.set(id, { step: 0, since: this.monotonic(), wallSince: this.now(), at: 0 });
  }

  private forget(id: string): void {
    this.unsent.delete(id);
    this.behind.delete(id);
    const wait = this.waiting.get(id);
    if (wait?.timer) clearTimeout(wait.timer);
    this.waiting.delete(id);
    this.deadlines.delete(id);
    this.attempts.delete(id);
    this.sentUnder.delete(id);
  }

  /** How long a receipt is awaited for this message when it goes now. */
  private receiptWindow(message: StoredMessage): number {
    return typeof this.timeoutMs === "number" ? this.timeoutMs : this.timeoutMs(message);
  }

  /** `sent`: the message as it went (`sentAs`). */
  private track(id: string, duration: number, sent: StoredMessage): void {
    this.clear(id);
    const timer = setTimeout(() => {
      // In a turn, and awaiting its receipt until then: a look in progress sends it again in its place, where it
      // used to find it neither awaiting a receipt nor queued, pass it by and send the later ones first.
      void this.turn(async () => {
        if (this.receipts.get(id) !== timer) return;
        this.receipts.delete(id);
        this.sentAs.delete(id);
        const message = await this.one(id);
        if (message?.via === "pkarr") await this.expired(message);
        else await this.requeue(id, "No receipt received yet.");
      }).catch(() => {});
    }, Math.min(Math.max(duration, 0), MAX_TIMER_MS));
    this.receipts.set(id, timer);
    this.sentAs.set(id, sent);
  }
  private clear(id: string): void { const timer = this.receipts.get(id); if (timer) clearTimeout(timer); this.receipts.delete(id); this.sentAs.delete(id); }
}

const days = (ms: number) => { const d = Math.round(ms / 86_400_000); return d >= 1 ? `${d} day${d === 1 ? "" : "s"}` : `${Math.round(ms / 60_000)} minutes`; };
