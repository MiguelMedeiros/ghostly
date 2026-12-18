import { REACTION_LIMITS, ReactionWindow, nextReactionNumber, reactionEmoji, reactionIsNewer, replySnippet, waitLeft, withoutAppLink, type WireReaction } from "@ghostly/core";
import { replyRef } from "../shared/replies";
import { isSystemLine } from "../shared/systemLines";
import type { ReactionNote, ReactionNoteKind, StoredMessage, WaitingReaction } from "../shared/types";

/*
 * Reactions to messages (WISP 400 § Reactions), as the engine keeps them: on the message's row, one per person, the
 * highest number winning. How they travel is the caller's: a 1:1 chat's session or DHT envelopes, a group's frames.
 * A chat is named as the engine files its messages: a link id, or `group:<id>`.
 */

export interface ReactionsHost {
  messages(chat: string): Promise<StoredMessage[]>;
  /** One row by its id (`db.getMessage`): the row a reaction names is found so first, and a long chat is not read whole. */
  message?(chat: string, id: string): Promise<StoredMessage | undefined>;
  /**
   * The rows of a 1:1 chat a wire id may name besides `peer_` and `me_` and that id, each read alone after those: a file
   * of mine and a payment go by their time here, and by their own id on the wire.
   */
  rows?(chat: string, id: string): Promise<string[]>;
  /**
   * The rows of a 1:1 chat that go by another id than their own, by that id, read once in a run (as `PinsHost.unkeyed`);
   * undefined when the host keeps none for that chat. With them, a reaction of mine naming an id no row goes by reads
   * no history.
   */
  unkeyed?(chat: string): Promise<ReadonlyMap<string, string>> | undefined;
  /** Changes one row in place (`db.patchMessage`); undefined when the row is gone. */
  patch(chat: string, id: string, change: (message: StoredMessage) => Partial<StoredMessage> | null): Promise<StoredMessage | undefined>;
  /** Row `id` of the chat changed: the pages hear it. `note`: its latest reaction, when this one is it. */
  changed(chat: string, id: string, note?: ReactionNote): Promise<void> | void;
  /** Someone reacted to a message of mine: a quiet notice (the pages mute it with the chat). */
  notify?(chat: string, key: string): void;
  /**
   * What waits in a 1:1 chat changed (those whose wait ended let go): kept on disk before a reaction is confirmed to
   * the contact, who never says it again once it is (WISP 401 § Reactions), and read back at start (`restore`). A
   * group's wait in memory.
   */
  keep?(chat: string, waiting: WaitingReaction[]): Promise<void>;
  /** Whether `by` is still someone this group takes reactions from, asked again for one that waited (absent: yes). */
  believed?(chat: string, by: string): boolean;
  /** My member key in a private group's chat (none in a community or a 1:1 chat): a new one each time I am invited back. */
  memberKey?(chat: string): string | undefined;
  /**
   * A community's chat: when a welcome let me back in under a member key other than the one I held (`StoredGroup.myKeySince`),
   * since when I hold it. Undefined while I hold the key I first joined with: nothing of mine is from before.
   */
  keySince?(chat: string): number | undefined;
  /**
   * My highest reaction number in a chat or group as it keeps it (`StoredLink.reactionsLast`, `StoredGroup.reactionsLast`,
   * written by the caller of `mine` with each one): the first reaction of mine in a run reads no history for it.
   * Undefined where none is kept (one from before it was): its history is read once in the run, as before.
   */
  lastMine?(chat: string): number | undefined;
  /**
   * When I joined a private group under my member key `key`, as the group keeps it (`StoredGroup.joinedUnder`):
   * undefined where none is kept under that key (a group from before it was, or one kept under a key I held before).
   */
  joinedKept?(chat: string, key: string): number | undefined;
  /** When I joined under `key`, read from the history: the group keeps it, and the next run reads none for it. */
  keepJoined?(chat: string, key: string, at: number): void;
  now?(): number;
}

/** Why a reaction is not kept: said to whoever asked for it. */
export type ReactionRefusal = string;

/** Where a received reaction went: shown, older than what is shown, waiting (for its message, or for a group member's next window), or dropped (no room, or not kept on disk). */
export type ReactionOutcome = "applied" | "stale" | "waiting" | "dropped";

const isGroup = (chat: string) => chat.startsWith("group:");

/** Messages per group member whose highest reaction number `Reactions.receive` remembers, to know a copy without a read. */
const SEEN_PER_MEMBER = 64;

/** How often a 1:1 chat is read whole for received reactions its rows' ids did not find (`Reactions.find`). */
export const REACTION_LOOKUP_MS = 10_000;

/** The row a reaction names in a chat: the id both sides know it by (`replyRef`). */
export function reactionTarget(messages: readonly StoredMessage[], id: string, group: boolean): StoredMessage | undefined {
  return messages.find(m => replyRef(m, group) === id);
}

/** The latest reaction shown in a chat's history, for the chat list after a restart. */
export function latestReaction(messages: readonly StoredMessage[]): ReactionNote | undefined {
  let best: ReactionNote | undefined;
  for (const message of messages) for (const [by, r] of Object.entries(message.reactions ?? {})) {
    if (r.e && (!best || r.at > best.at)) best = note(message, by, r.e, r.at);
  }
  return best;
}

/** Every reaction that stands in `messages` but `shown`, oldest first: those a running engine showed before it, one after another. */
export function reactionsBefore(messages: readonly StoredMessage[], shown: ReactionNote): ReactionNote[] {
  const before: ReactionNote[] = [];
  for (const message of messages) for (const [by, r] of Object.entries(message.reactions ?? {})) {
    if (r.e && !(message.id === shown.message && by === shown.by)) before.push(note(message, by, r.e, r.at));
  }
  return before.sort((a, b) => a.at - b.at);
}

function note(message: StoredMessage, by: string, emoji: string, at: number): ReactionNote {
  const kind = noteKind(message);
  return { at, by, emoji, snippet: noteSnippet(message), mine: message.sender === "me", message: message.id, ...(kind && { kind }) };
}

export const reactionNote = note;

/** A note's line of its message: its text's, an app card's without its bundle's link. */
const noteSnippet = (message: StoredMessage) => replySnippet(withoutAppLink(message.text, message.card));

/**
 * What a note's message is where its text is only an English fallback (`ReactionNote.kind`), for the chat list: a group's,
 * whose rows the list never holds, and a 1:1 chat's, whose rows past its newest page it holds only once the chat opens.
 */
function noteKind(message: StoredMessage): ReactionNoteKind | undefined {
  const { card, file } = message;
  if (card?.kind === "app") return { app: { ref: card.ref, title: card.title, ...(card.version && { version: card.version }) } };
  if (file?.voice) return { voice: file.voice.duration };
  if (file?.video) return { video: file.video.duration };
  return undefined;
}

/** The note again after its message changed (an edit): its line is the message's text now. Undefined when nothing changed. */
export function noteAfterChange(current: ReactionNote, message: StoredMessage): ReactionNote | undefined {
  const snippet = noteSnippet(message), kind = noteKind(message);
  if (snippet === current.snippet && JSON.stringify(kind) === JSON.stringify(current.kind)) return undefined;
  const next: ReactionNote = { ...current, snippet };
  if (kind) next.kind = kind; else delete next.kind;
  return next;
}

/** The note as its message's row has it now, when that reaction still stands there (not replaced, not taken back). */
export function noteIfStanding(current: ReactionNote, message: StoredMessage): ReactionNote | undefined {
  const r = message.reactions?.[current.by];
  return r?.e && r.e === current.emoji && r.at === current.at ? note(message, current.by, r.e, r.at) : undefined;
}

/**
 * My reactions in a private group to say again to an edge that opened, in case it missed them: the newest `limit`,
 * newest first (what the member is likeliest to have missed lands before its pace runs out), of this membership only.
 * One made before I was removed and invited again went out under my old member key; said again now it would go under
 * the new one, and every member would show it twice.
 */
export function groupReactionsToResend(messages: readonly StoredMessage[], limit: number): WireReaction[] {
  const joinedAt = lastJoined(messages);
  return messages.flatMap(m => {
    const r = m.reactions?.me, id = replyRef(m, true);
    return r && id && r.at >= joinedAt ? [{ id, e: r.e, n: r.n }] : [];
  }).sort((a, b) => b.n - a.n).slice(0, limit);
}

/** When I last joined a group (its "You joined" line): my reactions from before went out under a member key I may hold no more. */
export function lastJoined(messages: readonly StoredMessage[]): number {
  let at = 0;
  for (const m of messages) if (m.event === "joined" && !m.member) at = Math.max(at, m.timestamp);
  return at;
}

/** This side's highest number in a chat's history: the next one goes past it. */
function lastMine(messages: readonly StoredMessage[]): number {
  let last = 0;
  for (const m of messages) last = Math.max(last, m.reactions?.me?.n ?? 0);
  return last;
}

export class Reactions {
  /** Reactions to messages not here yet, per chat, until `REACTION_LIMITS.bufferMs` after they came (`buffer` per sender). */
  private readonly waiting = new Map<string, WaitingReaction[]>();
  /** One chat's reactions at a time: a burst for one message lands in order. */
  private queue = Promise.resolve();
  /** A group member's reactions taken per window (chat and member key), as a paired chat's session limits them. */
  private readonly memberPace = new Map<string, ReactionWindow>();
  /**
   * Per group chat and member: the highest number taken per message, the newest `SEEN_PER_MEMBER`. On hubs a member's
   * reaction comes once from each hub it has an edge with: the copy is stale before it spends a place in the window.
   */
  private readonly seen = new Map<string, Map<string, number>>();
  /** Per group chat, per member: its reactions past the window, by message, waiting for room (`hold`). */
  private readonly held = new Map<string, Map<string, Map<string, WireReaction>>>();
  private readonly heldTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private stopped = false;
  /**
   * This side's highest number per chat: what the chat keeps of it (`ReactionsHost.lastMine`), else read from its
   * history, the first time I react in it in a run, then each number given out. It only has to grow, so a row deleted
   * since leaves it too high and nothing is wrong.
   */
  private readonly last = new Map<string, number>();
  /** Per private group's chat: my member key and when I joined under it (`joinedAt`). */
  private readonly joined = new Map<string, { key: string; at: number }>();
  /** Per 1:1 chat: when it was last read whole for a received reaction, and the read of those that waited meanwhile. */
  private readonly lookups = new Map<string, { at: number; timer?: ReturnType<typeof setTimeout> }>();

  constructor(private readonly host: ReactionsHost) {}

  private now(): number { return this.host.now?.() ?? Date.now(); }

  private run<T>(task: () => Promise<T>): Promise<T> {
    const next = this.queue.then(task, task);
    this.queue = next.then(() => {}, () => {});
    return next;
  }

  /**
   * This side reacts (`emoji` "" takes its reaction back): shown here at once, and the wire reaction to send. The
   * message is named by its id here or the id both sides know it by. `pending`: what still waits to be confirmed in
   * this chat, which the new number must pass.
   */
  mine(chat: string, messageId: unknown, emoji: unknown, pending: readonly WireReaction[] = []): Promise<{ reaction: WireReaction; message: StoredMessage } | { error: ReactionRefusal }> {
    return this.run(async () => {
      if (typeof messageId !== "string" || !messageId) return { error: "No message to react to" };
      const e = emoji === "" ? "" : reactionEmoji(emoji);
      if (e === null) return { error: "A reaction is one emoji" };
      const target = await this.named(chat, messageId);
      const group = isGroup(chat), id = target && replyRef(target, group);
      // A line the chat draws as the app's own (its joined line) takes none, as the app offers none on it (`replyTarget`);
      // one said before it was refused can still be taken back.
      if (!target || !id || (e && isSystemLine(target))) return { error: `That message is not in this ${group ? "group" : "chat"}, or takes no reaction` };
      const current = target.reactions?.me;
      if (!e && !current?.e) return { error: "No reaction of yours to take back" };
      let history: StoredMessage[] | undefined;
      const read = async () => history ??= await this.host.messages(chat);
      if (group && current?.e && current.at < (this.host.keySince?.(chat) ?? await this.joinedAt(chat, read))) return { error: "Your reaction to this message is from before you were removed and invited back, and stays as it is" };
      let last = this.last.get(chat) ?? this.host.lastMine?.(chat) ?? lastMine(await read());
      for (const p of pending) last = Math.max(last, p.n);
      // And the row's own: one of mine on it from my other device, synced here, goes past it on that message whatever.
      if (current) last = Math.max(last, current.n);
      const reaction: WireReaction = { id, e, n: nextReactionNumber(last, this.now()) };
      this.last.set(chat, reaction.n);
      const message = await this.write(chat, target, "me", reaction) ?? target;
      return { reaction, message };
    });
  }

  /**
   * A reaction of mine numbered `n` came onto a row of `chat` from my other device (companion sync): the next one here
   * goes past it. Raised only where my highest number is known in this run already; else it is read as `mine` reads it.
   */
  syncedMine(chat: string, n: number): void {
    const known = this.last.get(chat);
    if (known !== undefined && n > known) this.last.set(chat, n);
  }

  /**
   * When I joined a private group under the member key I hold now: removed and invited back, I hold a new one, and the
   * members keep a reaction of mine from before under the old one. Said again under the new key, a change or a take
   * back left it standing for them, beside the new one. What the group keeps (`joinedKept`), else read from the history
   * once per key and kept: a one-shot `group react` that changed or took back one read the whole group each time, 0.13 s
   * and 25 MB more at 20,000 messages.
   */
  private async joinedAt(chat: string, read: () => Promise<StoredMessage[]>): Promise<number> {
    const key = this.host.memberKey?.(chat);
    if (!key) return 0;
    const known = this.joined.get(chat);
    if (known?.key === key) return known.at;
    const kept = this.host.joinedKept?.(chat, key);
    if (kept !== undefined) { this.joined.set(chat, { key, at: kept }); return kept; }
    const messages = await read(), at = lastJoined(messages);
    this.joined.set(chat, { key, at });
    this.host.keepJoined?.(chat, key, at);
    // Read whole already: my highest number in it is not read again.
    if (!this.last.has(chat)) this.last.set(chat, lastMine(messages));
    return at;
  }

  /**
   * A reaction that came from `by` (`peer`, or a member's key), already authenticated as theirs. A message not here
   * yet keeps it for five minutes; past the room for that sender, it is dropped (and, on a 1:1 session, not confirmed).
   * Past `REACTION_LIMITS.receive` a window from one group member, the rest wait for the next window (`hold`): a
   * community's catch-up hands back every reaction of a member at once, and one dropped is never handed again.
   */
  receive(chat: string, by: string, reaction: WireReaction): Promise<ReactionOutcome> {
    if (isGroup(chat)) {
      const key = `${chat}\n${by}`;
      let pace = this.memberPace.get(key);
      if (!pace) this.memberPace.set(key, pace = new ReactionWindow(REACTION_LIMITS.receive, REACTION_LIMITS.windowMs, () => this.now()));
      // Behind those that wait already, so a member's reactions are taken in the order they came.
      if (this.held.get(chat)?.has(by)) return Promise.resolve(this.hold(chat, by, reaction, pace));
      let seen = this.seen.get(key);
      if (!seen) this.seen.set(key, seen = new Map());
      if (!reactionIsNewer(seen.has(reaction.id) ? { n: seen.get(reaction.id)! } : undefined, reaction.n)) return Promise.resolve("stale");
      if (!pace.take()) return Promise.resolve(this.hold(chat, by, reaction, pace));
      seen.delete(reaction.id);
      seen.set(reaction.id, reaction.n);
      if (seen.size > SEEN_PER_MEMBER) seen.delete(seen.keys().next().value!);
      // One already shown (a copy the newest above no longer holds) gives its place back. One that waits for its
      // message, or found no room to, is not shown: said again once its wait is over, it is taken, not called stale.
      // Nor is a copy of one that waits still (`wait` calls it stale): that one too may be let go unshown.
      return this.take(chat, by, reaction).then(outcome => {
        if (outcome === "stale") pace.giveBack();
        const unshown = outcome === "stale" ? this.waits(chat, by, reaction) : outcome !== "applied";
        if (unshown && seen.get(reaction.id) === reaction.n) seen.delete(reaction.id);
        return outcome;
      });
    }
    return this.take(chat, by, reaction);
  }

  private take(chat: string, by: string, reaction: WireReaction): Promise<ReactionOutcome> {
    return this.run(async () => {
      const target = await this.find(chat, reaction.id, true);
      if (!target) return await this.wait(chat, by, reaction);
      if (!reactionIsNewer(target.reactions?.[by], reaction.n)) return "stale";
      await this.write(chat, target, by, reaction);
      return "applied";
    });
  }

  /**
   * A reaction past what a group member's window takes: kept, the highest number per message, `REACTION_LIMITS.held` a
   * group at most (the oldest of the member holding the most go first), and taken when the window has room. The work stays what the window allows.
   */
  private hold(chat: string, by: string, reaction: WireReaction, pace: ReactionWindow): ReactionOutcome {
    let group = this.held.get(chat);
    if (!group) this.held.set(chat, group = new Map());
    let waiting = group.get(by);
    if (!waiting) group.set(by, waiting = new Map());
    const known = waiting.get(reaction.id);
    if (known && known.n >= reaction.n) return "stale";
    waiting.delete(reaction.id);
    waiting.set(reaction.id, reaction);
    let count = 0;
    for (const member of group.values()) count += member.size;
    // Past the room, the member holding the most gives its oldest (this one first among equals): one member's
    // reactions leave the others theirs.
    while (count > REACTION_LIMITS.held) {
      let most = by;
      for (const [member, reactions] of group) if (reactions.size > group.get(most)!.size) most = member;
      const reactions = group.get(most)!;
      reactions.delete(reactions.keys().next().value!);
      count--;
      if (!reactions.size && most !== by) group.delete(most);
    }
    this.takeLater(chat, by, pace);
    return waiting.has(reaction.id) ? "waiting" : "dropped";
  }

  private takeLater(chat: string, by: string, pace: ReactionWindow): void {
    const key = `${chat}\n${by}`;
    if (this.heldTimers.has(key) || this.stopped) return;
    this.heldTimers.set(key, setTimeout(() => { void this.takeHeld(chat, by).catch(() => {}); }, Math.max(50, pace.wait())));
  }

  /** The window of a member has room again: its reactions that waited are taken, oldest first, as many as it allows. */
  private async takeHeld(chat: string, by: string): Promise<void> {
    const key = `${chat}\n${by}`;
    this.heldTimers.delete(key);
    const group = this.held.get(chat), waiting = group?.get(by), pace = this.memberPace.get(key);
    if (this.stopped || !group || !waiting || !pace) return;
    for (const [id, reaction] of [...waiting]) {
      // Out of the group meanwhile (the member, or me): nothing of it is believed.
      if (this.host.believed && !this.host.believed(chat, by)) { waiting.clear(); break; }
      if (!pace.take()) break;
      // Unless a higher one took its place while the last was applied.
      if (waiting.get(id) !== reaction) continue;
      waiting.delete(id);
      if (await this.take(chat, by, reaction).catch(() => null) === "stale") pace.giveBack();
    }
    if (waiting.size) { this.takeLater(chat, by, pace); return; }
    if (group.get(by) === waiting) group.delete(by);
    if (!group.size) this.held.delete(chat);
  }

  /** The engine stops: what waits for a window is let go, and no timer is left. */
  stop(): void {
    this.stopped = true;
    this.dropHeld();
    for (const state of this.lookups.values()) clearTimeout(state.timer);
    this.lookups.clear();
  }

  private dropHeld(chat?: string): void {
    for (const [key, timer] of this.heldTimers) if (chat === undefined || key.startsWith(`${chat}\n`)) { clearTimeout(timer); this.heldTimers.delete(key); }
    if (chat === undefined) this.held.clear(); else this.held.delete(chat);
  }

  /** A message was kept: the reactions that waited for it are shown now. */
  stored(message: StoredMessage): Promise<void> {
    const list = this.waiting.get(message.linkId);
    if (!list?.length) return Promise.resolve();
    const id = replyRef(message, isGroup(message.linkId));
    if (!id || !list.some(w => w.reaction.id === id)) return Promise.resolve();
    return this.run(async () => {
      const all = this.live(this.waiting.get(message.linkId) ?? [], this.now());
      // A group member's taken only while still one, as one that waited for its window (`takeHeld`).
      const mine = all.filter(w => w.reaction.id === id && (!this.host.believed || !isGroup(message.linkId) || this.host.believed(message.linkId, w.by)))
        .sort((a, b) => a.reaction.n - b.reaction.n);
      const rest = all.filter(w => w.reaction.id !== id);
      this.waiting.set(message.linkId, rest);
      // The message just kept is their row: written to directly (the patch keeps only a newer one), the chat not read.
      for (const { by, reaction } of mine) await this.write(message.linkId, message, by, reaction);
      // Written first: a stop between the two only writes them again at start, where the patch keeps only a newer one.
      await this.keep(message.linkId, rest).catch(() => {});
    });
  }

  /** The row I react to: by its id here, as the pages name it, read alone; else by the id both sides know it by. */
  private async named(chat: string, id: string): Promise<StoredMessage | undefined> {
    if (this.host.message) return await this.host.message(chat, id) ?? this.find(chat, id);
    const messages = await this.host.messages(chat);
    return messages.find(m => m.id === id) ?? reactionTarget(messages, id, isGroup(chat));
  }

  /**
   * The row a received reaction names. Most often the row of that id (a group's), or of `peer_` or `me_` and that id (a
   * chat's), else a row the host knows that id names (a file of mine, a payment): those are read alone. Mine (the CLI's
   * typo, a message gone) then looks only among the rows the host knows by another id (`unkeyed`), when it keeps them:
   * each one read the whole chat, 0.7 s at 100,000 messages. Any other (one not here yet) is looked for in the whole
   * chat; in a group there is no other, since a row that takes a reaction goes by its own id there. A `received` one is
   * looked for so at most once a `REACTION_LOOKUP_MS` per chat, since the contact can name ids that never were: one
   * that comes meanwhile waits, and the next read finds what waited (`lookUpWaiting`).
   */
  private async find(chat: string, id: string, received = false): Promise<StoredMessage | undefined> {
    const group = isGroup(chat);
    if (this.host.message) {
      for (const rowId of group ? [id] : [`peer_${id}`, `me_${id}`]) {
        const row = await this.host.message(chat, rowId);
        if (row && replyRef(row, group) === id) return row;
      }
      if (group) return undefined;
      for (const rowId of await this.host.rows?.(chat, id) ?? []) {
        const row = await this.host.message(chat, rowId);
        if (row && replyRef(row, false) === id) return row;
      }
      const unkeyed = received ? undefined : this.host.unkeyed?.(chat);
      if (unkeyed) {
        const rowId = (await unkeyed).get(id), row = rowId === undefined ? undefined : await this.host.message(chat, rowId);
        return row && replyRef(row, false) === id ? row : undefined;
      }
      if (received && !this.lookupDue(chat)) return undefined;
    }
    return reactionTarget(await this.host.messages(chat), id, group);
  }

  /**
   * Whether a received reaction may read the chat whole now; if not, a read of those that wait is due when it may. A
   * last read dated after now was taken before the device clock went back: over (`waitLeft`), or the next read waited
   * the whole step and what waited for it gave up first.
   */
  private lookupDue(chat: string): boolean {
    const now = this.now();
    let state = this.lookups.get(chat);
    if (!state) this.lookups.set(chat, state = { at: -Infinity });
    const left = waitLeft(state.at, REACTION_LOOKUP_MS, now);
    if (left === 0) { state.at = now; return true; }
    if (!state.timer && !this.stopped) {
      const due = state;
      due.timer = setTimeout(() => { due.timer = undefined; void this.lookUpWaiting(chat, due).catch(() => {}); }, left);
    }
    return false;
  }

  /**
   * What still waits in a list at `now`. A wait ending further off than `REACTION_LIMITS.bufferMs` was set before the
   * device clock went back: it ends that long from now, written back, not the whole step later (holding a sender's
   * room meanwhile). A clock set forward only ends a wait early.
   */
  private live(list: readonly WaitingReaction[], now: number): WaitingReaction[] {
    return list.filter(w => {
      if (w.until - now > REACTION_LIMITS.bufferMs) w.until = now + REACTION_LIMITS.bufferMs;
      return w.until > now;
    });
  }

  /** The chat read whole once for the reactions that wait in it: those whose row it has land, newest last. */
  private lookUpWaiting(chat: string, due: { at: number }): Promise<void> {
    return this.run(async () => {
      const now = this.now(), list = this.live(this.waiting.get(chat) ?? [], now);
      if (this.stopped || this.lookups.get(chat) !== due || !list.length) return;
      due.at = now;
      const messages = await this.host.messages(chat);
      const found = list.flatMap(w => { const target = reactionTarget(messages, w.reaction.id, false); return target ? [{ ...w, target }] : []; });
      if (!found.length) return;
      const rest = list.filter(w => !found.some(f => f.by === w.by && f.reaction === w.reaction));
      this.waiting.set(chat, rest);
      for (const { target, by, reaction } of found.sort((a, b) => a.reaction.n - b.reaction.n)) await this.write(chat, target, by, reaction);
      await this.keep(chat, rest).catch(() => {});
    });
  }

  /**
   * At start, what waited in a 1:1 chat when the engine stopped (`ReactionsHost.keep`): it waits again until its time,
   * and one whose message landed before the stop wrote it is written now. `messages`: the chat's history.
   */
  restore(chat: string, waiting: readonly WaitingReaction[], messages: readonly StoredMessage[]): Promise<void> {
    return this.run(async () => {
      const list = this.live(waiting, this.now());
      const found = list.flatMap(w => { const target = reactionTarget(messages, w.reaction.id, false); return target ? [{ ...w, target }] : []; });
      const rest = list.filter(w => !found.some(f => f.by === w.by && f.reaction === w.reaction));
      this.waiting.set(chat, [...this.waiting.get(chat) ?? [], ...rest]);
      for (const { target, by, reaction } of found.sort((a, b) => a.reaction.n - b.reaction.n)) await this.write(chat, target, by, reaction);
      if (rest.length < waiting.length) await this.keep(chat, this.waiting.get(chat)!).catch(() => {});
    });
  }

  /** What waits in a 1:1 chat, on disk (`ReactionsHost.keep`); a group's stays in memory. */
  private keep(chat: string, waiting: readonly WaitingReaction[]): Promise<void> {
    return isGroup(chat) || !this.host.keep ? Promise.resolve() : this.host.keep(chat, [...waiting]);
  }

  /**
   * A chat is gone: nothing waits for it any more, and my highest number in it is read again if it comes back. Its
   * members' windows go too: else every member heard from stayed in memory for the rest of the run.
   */
  forget(chat: string): void {
    this.dropHeld(chat);
    for (const key of this.seen.keys()) if (key.startsWith(`${chat}\n`)) this.seen.delete(key);
    for (const key of this.memberPace.keys()) if (key.startsWith(`${chat}\n`)) this.memberPace.delete(key);
    this.waiting.delete(chat);
    this.last.delete(chat);
    this.joined.delete(chat);
    clearTimeout(this.lookups.get(chat)?.timer);
    this.lookups.delete(chat);
  }

  /**
   * `receive` for a group member's reaction, as the group's hubs count it taken or not (`MeshHubs.tookReaction`): a
   * copy of one that still waits, for its message or for room, is `waiting` too, since the one it copies may yet be let
   * go unshown.
   */
  async receiveInGroup(chat: string, by: string, reaction: WireReaction): Promise<ReactionOutcome> {
    const outcome = await this.receive(chat, by, reaction);
    return outcome === "stale" && this.waits(chat, by, reaction) ? "waiting" : outcome;
  }

  /**
   * Whether `by`'s reaction to that message, numbered `reaction.n` or higher, still waits here (`receiveInGroup`); a
   * hub's copy of it changes nothing until that wait ends (`GroupsHost.groupReactionWaits`).
   */
  waits(chat: string, by: string, reaction: WireReaction): boolean {
    const now = this.now(), held = this.held.get(chat)?.get(by)?.get(reaction.id);
    if (held && held.n >= reaction.n) return true;
    return this.live(this.waiting.get(chat) ?? [], now).some(w => w.by === by && w.reaction.id === reaction.id && w.reaction.n >= reaction.n);
  }

  /** A reaction to a message not here yet waits for it: in a 1:1 chat, on disk before it is confirmed (`keep`). */
  private async wait(chat: string, by: string, reaction: WireReaction): Promise<ReactionOutcome> {
    const now = this.now();
    const list = this.live(this.waiting.get(chat) ?? [], now);
    // The same person's reaction to that message, waiting already: the newer one of the two waits.
    const same = list.find(w => w.by === by && w.reaction.id === reaction.id);
    if (same && same.reaction.n >= reaction.n) return "stale";
    const kept = list.filter(w => w !== same);
    this.waiting.set(chat, kept);
    // Room per sender: in a group, one member's reactions leave the others' theirs.
    if (kept.filter(w => w.by === by).length >= REACTION_LIMITS.buffer) return "dropped";
    const entry = { by, reaction, until: now + REACTION_LIMITS.bufferMs };
    kept.push(entry);
    try { await this.keep(chat, kept); } catch {
      // Not on disk: not confirmed either, so the contact says it again.
      kept.splice(kept.indexOf(entry), 1);
      return "dropped";
    }
    return "waiting";
  }

  private async write(chat: string, target: StoredMessage, by: string, reaction: WireReaction): Promise<StoredMessage | undefined> {
    const at = this.now();
    const written = await this.host.patch(chat, target.id, row => reactionIsNewer(row.reactions?.[by], reaction.n)
      ? { reactions: { ...row.reactions, [by]: { e: reaction.e, n: reaction.n, at } } } : null);
    if (!written) return undefined;
    const shown = reaction.e ? note(written, by, reaction.e, at) : undefined;
    if (shown && by !== "me" && written.sender === "me") this.host.notify?.(chat, `${written.id}:${by}:${reaction.n}`);
    await this.host.changed(chat, written.id, shown);
    return written;
  }
}
