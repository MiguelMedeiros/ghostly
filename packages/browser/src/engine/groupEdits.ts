import {
  EDIT_RATE_WINDOW_MS, EDIT_RECEIVE_LIMIT, EDIT_SEND_LIMIT, GROUP_EDIT_TEXT_BYTES, MAX_EDITS_PER_MESSAGE, MENTION_EVERYONE, RateWindow, STATUS_CARD_LIMITS, carryMentions, mentionsMember, heardTime, utf8Encode, validMentions,
  type GroupEdit, type GroupMention, type StatusCard,
} from "@ghostly/core";
import { GROUP_MESSAGE_ID, canEditInGroup, canRemove, isJoinNotice, takesPeerEdit, withEdit } from "../shared/edits";
import type { StoredMessage } from "../shared/types";
import { CardEditPacer, EditBuffer } from "./edits";
import { removalNumber, type Removal } from "./removals";
import { RESEND_POLICY } from "./outbox";

/*
 * Edits in groups (WISP 902 § Edits, both profiles), as the engine keeps them: on the message's row, the highest edit
 * number winning, the versions it replaces in its history, as in a 1:1 chat (WISP 400 § Edits). How an edit travels is
 * the group's (`send`): a private group's `group-edit` frames over the edges, a community's application frame.
 *
 * A group has no receipts: my edit is pending only until it was said to the group, at most `EDIT_SEND_LIMIT` per window
 * per group (a bot rewriting a status says only its latest text). A private group's member whose edge was down hears
 * every edit of mine it has not heard on that edge when it opens (`resend`); a community's members catch up from each other.
 */

export interface GroupEditsHost {
  messages(chat: string): Promise<StoredMessage[]>;
  /** The chat's history for `resend`: one read shared by the edges that open together (`messages` when not given). */
  history?(chat: string): Promise<StoredMessage[]>;
  /** One row by its id (`db.getMessage`): an edit names its message so, and a long group is not read whole for it. */
  message?(chat: string, id: string): Promise<StoredMessage | undefined>;
  /** Changes one row in place (`db.patchMessage`); undefined when the row is gone or nothing changed. */
  patch(chat: string, id: string, change: (message: StoredMessage) => Partial<StoredMessage> | null): Promise<StoredMessage | undefined>;
  /** Row `id` of the chat changed: the pages hear it. Never a new message: no sound, no unread, no move in the list. */
  changed(chat: string, id: string): Promise<void> | void;
  /** My key in an active group, who is in it now, whether it is a community, and whether I am its admin. */
  membership(groupId: string): { me: string; members: ReadonlySet<string>; community: boolean; admin?: boolean } | undefined;
  /** Why I am not in the group any more, as it shows it ("You were removed from this group"); undefined when it says none. */
  notMember?(groupId: string): string | undefined;
  /**
   * Whether my edit of message `messageId` may mention everyone: the group seals it only from its admin who was the
   * admin when the message was sent too (`Groups.editMentionsEveryone`). Not given: whenever I am a private group's admin.
   */
  mentionsEveryone?(groupId: string, messageId: string): boolean;
  /**
   * A member deleted its message for everyone (WISP 400 § Delete for everyone): it goes from this device with its file,
   * and its id is kept so a copy that comes again stays gone. Also for a message not here yet.
   */
  remove(chat: string, id: string): Promise<void>;
  /**
   * I deleted my message for everyone: it goes from this device as a member's removal does (`remove`), and from now on
   * it reads as a row of mine whose edit is the removal (`removalRow`): pending until said, then said again to an edge
   * that opens.
   */
  removeMine(chat: string, message: StoredMessage, removal: Removal): Promise<void>;
  /** A member's edit took my mention out of its message (`row`, as it is now): the group's "@" in the list goes back. */
  unmentioned?(chat: string, row: StoredMessage): Promise<void>;
  /** Says an edit to the group (a private group's: to member `to` alone, when given). An error when it could not go now. */
  send(groupId: string, edit: GroupEdit, to?: string): Promise<string | null>;
  /**
   * Whether a member's edge took this edit of mine once it was said (`Groups.taken`): false when every edge was down, and
   * it then waits for `resend`. Not given: always.
   */
  taken?(groupId: string, edit: GroupEdit): boolean;
  /**
   * The open edge of a private group to a member, as what tells one connection from the next; undefined while it is
   * down. `resend` says nothing to an edge that is down and goes on only while it is the same. Not given: always up.
   */
  edge?(groupId: string, member: string): unknown;
  /**
   * The ids of my rows with an edit to say, as the group keeps them across runs (`StoredGroup.pendingEdits`): a run's
   * first edit reads those rows alone, not the group's whole history. Undefined where it keeps none (a group from before,
   * a community): read whole once, as before.
   */
  keptPending?(groupId: string): readonly string[] | undefined;
  /**
   * The chat's newest rows (one page, `GROUP_BOOT_WINDOW`), with my removals on their way: read once a run with a kept
   * list, for a row of mine an app from before left waiting without noting it there.
   */
  newest?(chat: string): Promise<StoredMessage[]>;
  /**
   * Keeps those ids (`keptPending`); undefined: past what the group keeps, its history is read once the next run. A list
   * that gains an id (or goes undefined) is written before this settles: the row it names is written after it.
   */
  keepPending?(groupId: string, ids: readonly string[] | undefined): Promise<void> | void;
  now?(): number;
}

/** The rows with an edit to say a group keeps across runs (`GroupEditsHost.keepPending`), as many as a 1:1 chat. */
const PENDING_KEPT = 500;

/**
 * What `edit` answers: `refused` when it is not something to edit (the page says so and keeps the edit open). `e`: a
 * removal's edit number (`removeMine`), what `Groups.taken` counts it by. `missing`, with a refusal once the message
 * was looked for: whether the group has no message of that id (the CLI says "not found" without reading for it again).
 */
export interface GroupEditResult { error: string | null; refused?: boolean; missing?: boolean; messageId?: string; e?: number }

/** My edits said again on an edge in one window (`GROUP_EDIT_RESEND_WINDOW_MS`): below what a receiver takes in one. */
export const GROUP_EDIT_RESEND = 16;
/** A second past the receiver's window, so one window's edits have left it on the member's side whatever the edge's delay. */
export const GROUP_EDIT_RESEND_WINDOW_MS = EDIT_RATE_WINDOW_MS + 1_000;
/** An edge that opens for the first time since the app started hears my newest edits again, this many messages at most. */
export const GROUP_EDIT_CATCH_UP = 256;
/** Members' edits past what a window takes, kept per group until it has room: as many as a community's store hands back. */
export const GROUP_EDITS_HELD = 256;
/** An edit that could not go (no epoch key yet) is tried again after this long. */
const RETRY_MS = 10_000;

const chatOf = (groupId: string) => `group:${groupId}`;
/** What a row of mine says to the group as its latest edit: a removal its fallback text alone (WISP 400 § Delete for everyone). */
const said = (m: StoredMessage): GroupEdit => m.removed ? { id: m.id, e: m.edit!.seq, ts: m.edit!.at, m: m.text, rm: true }
  : { id: m.id, e: m.edit!.seq, ts: m.edit!.at, m: m.text, ...(m.mentions?.length && { k: m.mentions }), ...(m.card && { sc: m.card }) };
const resendKey = (groupId: string, member: string) => `${groupId}\n${member}`;
/**
 * A row of mine in a group written under a member key I no longer hold: removed, then invited back (a community: let
 * back in by a link the admin replaced), I came in with a new key, and the group knows my lines from before by the old
 * one. Its session refuses their edits, and every member drops them.
 */
const underOldKey = (message: StoredMessage, membership: { me: string }) => !message.id.startsWith(`${membership.me}:`);

export class GroupEdits {
  private readonly now: () => number;
  private readonly buffer: EditBuffer<GroupEdit & { sender: string }>;
  /** Members' status card updates, applied at most once a second per message (WISP 405 · Status Cards). */
  private readonly cards: CardEditPacer;
  private readonly sendPace = new Map<string, RateWindow>();
  private readonly receivePace = new Map<string, RateWindow>();
  /** Per group, per member (`group\nmember`): its edits past the window, by message, waiting for room (`hold`). */
  private readonly held = new Map<string, Map<string, Map<string, GroupEdit>>>();
  private readonly heldTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly flushing = new Map<string, Promise<void>>();
  /** Per group: my rows known to have an edit to say, each with when it was last told (`edit`), by `tick`. */
  private readonly known = new Map<string, Map<string, number>>();
  /**
   * Per group and member (`resendKey`): the last edit of mine said on its edge, in the order `resend` says them. What
   * comes after it is what the member has not heard there. Not kept across a restart.
   */
  private readonly heard = new Map<string, { at: number; id: string }>();
  /** The connection `resend` last spoke on, per group and member: a new one hears my latest edits again. */
  private readonly resentOn = new Map<string, unknown>();
  /** The list of my edited messages a paced resend goes on with, and the edge it was read for (`resendNow`). */
  private readonly keptMine = new Map<string, { edge: unknown; mine: StoredMessage[] }>();
  private readonly resendPace = new Map<string, RateWindow>();
  private readonly resendTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly resending = new Map<string, Promise<void>>();
  private tick = 0;
  /**
   * The groups whose history was read for the rows with an edit to say: `known` has them all, and from then on those
   * rows alone are read (`host.message`). An edit costs what it does in a short group, however long this one is.
   */
  private readonly learnt = new Set<string>();
  /** The groups whose newest rows were read this run for one of mine an app from before left waiting (`pending`). */
  private readonly healed = new Set<string>();
  /** Per group: my rows kept by the group (`note`) whose write as waiting has not settled yet. */
  private readonly noted = new Map<string, Set<string>>();
  private stopped = false;

  constructor(private readonly host: GroupEditsHost) {
    this.now = host.now ?? Date.now;
    this.buffer = new EditBuffer(this.now);
    this.cards = new CardEditPacer(this.now);
  }

  /**
   * Edits a text of mine in a group: the new text here at once, and to the group as soon as the pace allows. Mentions
   * the message had stay where their words still are; `added` are those picked while editing. `card`: the status card
   * of the new version, already checked (WISP 405 · Status Cards); a card message then takes `STATUS_CARD_LIMITS.edits`.
   */
  async edit(groupId: string, messageId: string, raw: string, added: readonly GroupMention[] = [], card?: StatusCard): Promise<GroupEditResult> {
    const looked: { missing?: boolean } = {};
    const refuse = (error: string) => ({ error, refused: true, ...looked });
    const membership = this.host.membership(groupId);
    if (!membership) return refuse(this.notMember(groupId));
    if (typeof messageId !== "string" || typeof raw !== "string") return refuse("No message to edit");
    const chat = chatOf(groupId);
    const message = await this.find(chat, messageId);
    looked.missing = !message;
    if (!message || !canEditInGroup(message)) return refuse("Only your own text messages can be edited");
    // Mine, but under the key I had before: said as such, not as someone else's (a reply was offered for it).
    if (underOldKey(message, membership)) return refuse("This message is from before you were removed and invited back, and can't be edited now");
    const text = raw.trim();
    if (!text) return refuse("An edit cannot be empty. Delete the message instead.");
    if (isJoinNotice(text)) return refuse("An edit cannot read as a join notice.");
    if (utf8Encode(text).length > GROUP_EDIT_TEXT_BYTES) return refuse(`Message exceeds ${GROUP_EDIT_TEXT_BYTES} UTF-8 bytes.`);
    // Everyone: a private group's admin only, in a message sent while it was the admin too, as the group seals it
    // (`GroupSession.sendEdit`): one asked for otherwise is refused, never kept here while the members get none.
    const picked = Array.isArray(added) ? added : [], admin = !membership.community && !!membership.admin;
    const everyone = admin && this.host.mentionsEveryone?.(groupId, messageId) !== false;
    if (admin && !everyone && validMentions(picked, text, true).some(m => m.k === MENTION_EVERYONE))
      return refuse("This message was sent before you were the group's admin: an edit of it cannot mention everyone. Send a new message to mention everyone.");
    const mentions = carryMentions(message, text, picked, everyone);
    if (text === message.text && JSON.stringify(mentions) === JSON.stringify(message.mentions ?? []) && JSON.stringify(card ?? null) === JSON.stringify(message.card ?? null)) return { error: null, messageId };
    const most = card ? STATUS_CARD_LIMITS.edits : MAX_EDITS_PER_MESSAGE, at = this.now();
    // Numbered on the row as it is now: another edit of it made at the same time (two task updates of one card) may have
    // taken the next number since it was read, and the second under that number would never be said.
    let over = false;
    // Kept before the row says it waits: an app that stops in between still finds it the next run.
    const done = await this.note(groupId, messageId);
    try {
      await this.host.patch(chat, messageId, current => {
        const seq = (current.edit?.seq ?? 0) + 1;
        if (seq > most) { over = true; return null; }
        const next = withEdit(current, { seq, at, text, card, pending: true });
        return { text: next.text, edit: next.edit, card: next.card, mentions: mentions.length ? mentions : undefined };
      });
      // Told once the row says so: a look that read it as said meanwhile must not forget it.
      if (this.host.message && !over) this.told(groupId).set(messageId, ++this.tick);
    } finally { done(); }
    if (over) return refuse(`This message was edited ${most} times, the most one takes.`);
    await this.host.changed(chat, messageId);
    // One pass: said now when the pace allows (then it is no longer pending), else a timer says it later.
    await this.flush(groupId).catch(() => {});
    return { error: null, messageId };
  }

  /**
   * Deletes a message of mine for everyone (WISP 400 § Delete for everyone): gone here at once, and its removal said to
   * the group as the message's last edit, at the pace of edits. A text, a card, a file or a voice message; never a
   * payment, a note or an event line.
   */
  async removeMine(groupId: string, messageId: string): Promise<GroupEditResult> {
    const refuse = (error: string) => ({ error, refused: true });
    const membership = this.host.membership(groupId);
    if (!membership) return refuse(this.notMember(groupId));
    const chat = chatOf(groupId);
    const message = typeof messageId === "string" ? await this.find(chat, messageId) : undefined;
    if (!message || message.removed || message.sender !== "me" || !GROUP_MESSAGE_ID.test(message.id)) return refuse("Only your own messages can be deleted for everyone");
    if (underOldKey(message, membership)) return refuse("This message is from before you were removed and invited back, and can't be deleted for everyone now");
    if (!canRemove(message)) return refuse("A payment, a request or a notice cannot be deleted for everyone");
    const e = removalNumber(message.edit?.seq);
    const done = await this.note(groupId, messageId);
    try {
      await this.host.removeMine(chat, message, { id: message.id, e, at: this.now(), pending: true });
      if (this.host.message) this.told(groupId).set(messageId, ++this.tick);
    } finally { done(); }
    await this.flush(groupId).catch(() => {});
    return { error: null, messageId, e };
  }

  /** What an edit or a removal in a group I am not in is refused with: the group's reason, as a message or a reaction is. */
  private notMember(groupId: string): string {
    return this.host.notMember?.(groupId) ?? "You are not in this group";
  }

  /** Says my pending edits in a group, oldest first, at the pace allowed; what waits goes when the window has room. */
  flush(groupId: string): Promise<void> {
    const running = this.flushing.get(groupId);
    if (running) return running.then(() => this.flush(groupId));
    const run = this.run(groupId).finally(() => this.flushing.delete(groupId));
    this.flushing.set(groupId, run);
    return run;
  }

  private async run(groupId: string): Promise<void> {
    clearTimeout(this.timers.get(groupId));
    this.timers.delete(groupId);
    const membership = this.host.membership(groupId);
    if (this.stopped || !membership) return;
    const chat = chatOf(groupId), now = this.now();
    const due = (await this.pending(groupId)).sort((a, b) => a.edit!.at - b.edit!.at);
    let pace = this.sendPace.get(groupId);
    if (!pace) this.sendPace.set(groupId, pace = new RateWindow(EDIT_SEND_LIMIT, EDIT_RATE_WINDOW_MS, this.now));
    let retry = Infinity;
    for (const message of due) {
      const edit = message.edit!;
      // Not said for as long as a message is tried: given up on, the text stays as it is here, not confirmed.
      if (now - edit.at >= RESEND_POLICY.windowMs) { await this.settle(chat, message.id, edit.seq, true); continue; }
      // Waiting since before I was removed and invited back: its session refuses it under the key I hold now, and every
      // member would drop it. Tried every `RETRY_MS` for days, it never went; it stops here, not confirmed.
      if (underOldKey(message, membership)) { await this.settle(chat, message.id, edit.seq, true); continue; }
      if (!pace.take()) { retry = Math.min(retry, pace.wait()); break; }
      const saying = said(message);
      const error = await this.host.send(groupId, saying);
      if (error) { retry = Math.min(retry, RETRY_MS); continue; }
      // Said with every edge down: an edge that opens hears it (`resend`), and until one takes it, it is not confirmed.
      await this.settle(chat, message.id, edit.seq, this.host.taken?.(groupId, saying) === false);
    }
    if (Number.isFinite(retry) && !this.stopped) this.timers.set(groupId, setTimeout(() => { void this.flush(groupId).catch(() => {}); }, Math.max(50, retry)));
  }

  /**
   * My rows of a group with an edit to say. The group's whole history is read for them once (always, with no
   * `host.message` to read one by); after that the known rows alone, and one that waits no more is forgotten, unless
   * it was told again while it was read.
   */
  private async pending(groupId: string): Promise<StoredMessage[]> {
    const waits = (m: StoredMessage) => m.sender === "me" && !!m.edit?.pending;
    const chat = chatOf(groupId), read = this.host.message;
    if (!read || !this.kept(groupId)) {
      const rows = (await this.host.messages(chat)).filter(waits);
      if (!read) return rows;
      for (const m of rows) if (!this.told(groupId).has(m.id)) this.told(groupId).set(m.id, this.tick);
      this.learnt.add(groupId);
      this.healed.add(groupId);
      await this.keep(groupId);
      return rows;
    }
    const known = this.told(groupId);
    let found = false;
    // Taken from the list kept: the newest rows too, once a run. An app from before edits a row of mine without noting it
    // in the list, and writes nothing else the list is checked by; this finds such an edit among my latest lines.
    if (!this.healed.has(groupId) && this.host.newest) {
      this.healed.add(groupId);
      for (const m of await this.host.newest(chat)) if (waits(m) && !known.has(m.id)) { known.set(m.id, this.tick); found = true; }
    }
    const asOf = this.tick, ids = [...known.keys()];
    const rows = await Promise.all(ids.map(id => read(chat, id)));
    const due = rows.filter((m, i): m is StoredMessage => {
      if (m && waits(m)) return true;
      if ((known.get(ids[i]) ?? 0) <= asOf) known.delete(ids[i]);
      return false;
    });
    if (found || known.size !== ids.length) await this.keep(groupId);
    return due;
  }

  /**
   * Whether `known` has all my rows of the group with an edit to say: read from its history once this run, or taken
   * from what the group keeps of them (`GroupEditsHost.keptPending`) the first time it is asked.
   */
  private kept(groupId: string): boolean {
    if (this.learnt.has(groupId)) return true;
    const ids = this.host.keptPending?.(groupId);
    if (!ids) return false;
    for (const id of ids) if (!this.told(groupId).has(id)) this.told(groupId).set(id, this.tick);
    this.learnt.add(groupId);
    return true;
  }

  /** What `known` holds (and `also`), for the group to keep (`GroupEditsHost.keepPending`); nothing while it may miss some. */
  private keep(groupId: string): Promise<void> | void {
    if (!this.host.keepPending || !this.kept(groupId)) return;
    const ids = [...new Set([...this.told(groupId).keys(), ...this.noted.get(groupId) ?? []])];
    return this.host.keepPending(groupId, ids.length > PENDING_KEPT ? undefined : ids);
  }

  /**
   * A row of mine about to wait to be said (an edit, a removal), kept by the group before it is written: one kept after
   * would be lost by an app that stops in between, and the next run, believing the list, would never say it. In `noted`
   * until `done` (once the row is written and `known` has it): not in `known` before, as a look that read the row before
   * it was written would forget it, yet in every list kept meanwhile.
   */
  private async note(groupId: string, id: string): Promise<() => void> {
    if (!this.host.message) return () => {};
    let ids = this.noted.get(groupId);
    if (!ids) this.noted.set(groupId, ids = new Set());
    ids.add(id);
    const done = () => { ids.delete(id); if (!ids.size && this.noted.get(groupId) === ids) this.noted.delete(groupId); };
    try { await this.keep(groupId); } catch (error) { done(); throw error; }
    return done;
  }

  private told(groupId: string): Map<string, number> {
    let known = this.known.get(groupId);
    if (!known) this.known.set(groupId, known = new Map());
    return known;
  }

  private async find(chat: string, id: string): Promise<StoredMessage | undefined> {
    return this.host.message ? this.host.message(chat, id) : (await this.host.messages(chat)).find(m => m.id === id);
  }

  /** My edit `seq` waits no more: said, or given up on. `unconfirmed`: no edge took it (`MessageEdit.unconfirmed`). */
  private async settle(chat: string, id: string, seq: number, unconfirmed = false): Promise<void> {
    const updated = await this.host.patch(chat, id, current => {
      if (!current.edit?.pending || current.edit.seq !== seq) return null;
      const { pending: _said, ...edit } = current.edit;
      return { edit: { ...edit, ...(unconfirmed && { unconfirmed: true as const }) } };
    });
    if (updated) await this.host.changed(chat, id);
  }

  /** An edge took my edit `seq` that none had taken: it is confirmed by a member now. */
  private async confirmed(chat: string, id: string, seq: number): Promise<void> {
    const updated = await this.host.patch(chat, id, current => {
      if (!current.edit?.unconfirmed || current.edit.pending || current.edit.seq !== seq) return null;
      const { unconfirmed: _taken, ...edit } = current.edit;
      return { edit };
    });
    if (updated) await this.host.changed(chat, id);
  }

  /**
   * An edit from a member, authenticated as `sender` by the group. Believed only while the sender is in the group (a
   * removed member's edits are dropped) and only of the sender's own message; the highest number wins. In a private
   * group a removal stands once its author is out too (`outlives`): the group took it under the epoch rules. One of a message
   * not here yet waits a minute for it. Past `EDIT_RECEIVE_LIMIT` a window from one member, the rest wait for the next
   * window (`hold`): a catch-up hands back every edit of an author at once, and one dropped is never handed again. One
   * the row has already (another hub's copy) gives its room back: the window counts the edits that change something.
   */
  async receive(groupId: string, sender: string, edit: GroupEdit): Promise<"applied" | "stale" | "waiting" | "dropped"> {
    const membership = this.host.membership(groupId);
    if (!membership || !(membership.members.has(sender) || outlives(membership, edit)) || sender === membership.me || !edit.id.startsWith(`${sender}:`)) return "dropped";
    const key = `${groupId}\n${sender}`;
    let pace = this.receivePace.get(key);
    if (!pace) this.receivePace.set(key, pace = new RateWindow(EDIT_RECEIVE_LIMIT, EDIT_RATE_WINDOW_MS, this.now));
    // Behind those that wait already, so a member's edits are taken in the order they came.
    if (this.held.get(groupId)?.has(key) || !pace.take()) return this.hold(groupId, sender, edit, pace);
    const result = await this.take(groupId, membership, sender, edit);
    if (result === "stale") pace.giveBack();
    return result;
  }

  /**
   * An edit past what a member's window takes: kept, the highest number per message, `GROUP_EDITS_HELD` messages a
   * group at most (the oldest of the member holding the most go first), and taken when the window has room. The work
   * stays what the window allows.
   */
  private hold(groupId: string, sender: string, edit: GroupEdit, pace: RateWindow): "waiting" | "dropped" {
    const key = `${groupId}\n${sender}`;
    let group = this.held.get(groupId);
    if (!group) this.held.set(groupId, group = new Map());
    let waiting = group.get(key);
    if (!waiting) group.set(key, waiting = new Map());
    const known = waiting.get(edit.id);
    if (known && known.e >= edit.e) return "dropped";
    waiting.delete(edit.id);
    waiting.set(edit.id, edit);
    let count = 0;
    for (const member of group.values()) count += member.size;
    // Past the cap the member holding the most loses its oldest (the one just held on a tie), a removal last, so one
    // member's flood never pushes out another's waiting edits or deletions for everyone.
    while (count > GROUP_EDITS_HELD) {
      let most = key;
      for (const [member, edits] of group) if (edits.size > group.get(most)!.size) most = member;
      const edits = group.get(most)!;
      let oldest = edits.keys().next().value!;
      for (const [id, held] of edits) if (!held.rm) { oldest = id; break; }
      edits.delete(oldest);
      count--;
      if (!edits.size && most !== key) group.delete(most);
    }
    if (!this.heldTimers.has(key) && !this.stopped) this.heldTimers.set(key, setTimeout(() => { void this.takeHeld(groupId, sender).catch(() => {}); }, Math.max(50, pace.wait())));
    return waiting.has(edit.id) ? "waiting" : "dropped";
  }

  /** The window of a member has room again: its edits that waited are taken, oldest first, as many as it allows. */
  private async takeHeld(groupId: string, sender: string): Promise<void> {
    const key = `${groupId}\n${sender}`;
    this.heldTimers.delete(key);
    const group = this.held.get(groupId), waiting = group?.get(key), pace = this.receivePace.get(key);
    if (this.stopped || !group || !waiting || !pace) return;
    for (const [id, edit] of [...waiting]) {
      const membership = this.host.membership(groupId);
      // Out of the group meanwhile (the member, or me): nothing of it is believed, but for a private group's removals.
      if (!membership) { waiting.clear(); break; }
      if (!membership.members.has(sender) && !outlives(membership, edit)) { waiting.delete(id); continue; }
      if (!pace.take()) break;
      // Unless a higher one took its place while the last was applied.
      if (waiting.get(id) !== edit) continue;
      waiting.delete(id);
      if (await this.take(groupId, membership, sender, edit).catch(() => null) === "stale") pace.giveBack();
    }
    if (waiting.size) { if (!this.heldTimers.has(key) && !this.stopped) this.heldTimers.set(key, setTimeout(() => { void this.takeHeld(groupId, sender).catch(() => {}); }, Math.max(50, pace.wait()))); return; }
    if (group.get(key) === waiting) group.delete(key);
    if (!group.size) this.held.delete(groupId);
  }

  private async take(groupId: string, membership: { me: string }, sender: string, edit: GroupEdit): Promise<"applied" | "stale" | "waiting" | "dropped"> {
    const chat = chatOf(groupId);
    const message = await this.find(chat, edit.id);
    // A removal is final, whatever it numbers and whatever the message is (a file too): only the author's own.
    if (edit.rm) {
      if (message && (message.sender !== "peer" || message.member !== sender || !canRemove(message))) return "dropped";
      await this.host.remove(chat, edit.id);
      return "applied";
    }
    if (!message) { this.buffer.hold(chat, { ...edit, sender }); return "waiting"; }
    // A card's update: paced per message, the highest number of those that came meanwhile applied when the time is up.
    if (edit.sc && message.member === sender && (message.edit?.seq ?? 0) < edit.e) {
      await this.cards.take(`${chat}\n${message.id}`, edit.e, async () => { await this.apply(chat, membership.me, sender, message, edit); });
      return "applied";
    }
    return this.apply(chat, membership.me, sender, message, edit);
  }

  /** A member's message was stored: an edit that came before it is shown now. True when it changed the row. */
  async stored(message: StoredMessage): Promise<boolean> {
    if (message.sender !== "peer" || !message.linkId.startsWith("group:")) return false;
    const early = this.buffer.take(message.linkId, message.id);
    const membership = early && this.host.membership(message.linkId.slice("group:".length));
    return !!early && !!membership?.members.has(early.sender) && await this.apply(message.linkId, membership.me, early.sender, message, early) === "applied";
  }

  private async apply(chat: string, me: string, sender: string, message: StoredMessage, edit: GroupEdit): Promise<"applied" | "stale" | "dropped"> {
    const takes = (m: StoredMessage) => takesPeerEdit(m, edit.m) && m.member === sender;
    if (!takes(message)) return "dropped";
    if ((message.edit?.seq ?? 0) >= edit.e) return "stale";
    let wasMentioned = false;
    const updated = await this.host.patch(chat, message.id, current => {
      if (!takes(current) || (current.edit?.seq ?? 0) >= edit.e) return null;
      wasMentioned = !!current.mentioned;
      const next = withEdit(current, { seq: edit.e, at: heardTime(edit.ts), heardAt: this.now(), text: edit.m, card: edit.sc });
      // Who it names now shows as such; an edit that names me is never a new mention (no sound, no @ in the list), and
      // is noted so a restart reads none from it either. One that kept me named since it came stays the mention it was.
      const names = mentionsMember(edit.k, me), byEdit = names && (!current.mentioned || !!current.mentionedByEdit);
      return { text: next.text, edit: next.edit, card: next.card, mentions: edit.k?.length ? edit.k : undefined, mentioned: names ? true : undefined, mentionedByEdit: byEdit ? true : undefined };
    });
    if (!updated) return "stale";
    // One that names me no more takes its "@" out of the list too, as a restart reads it from the history.
    if (wasMentioned && !updated.mentioned) await this.host.unmentioned?.(chat, updated);
    await this.host.changed(chat, message.id);
    return "applied";
  }

  /**
   * An edge of a private group opened: the member at its other end hears the edits of mine it has not heard on that
   * edge, the latest of each message, oldest first. `GROUP_EDIT_RESEND` go a window and the rest a window later each,
   * while the edge is the same: a member away while I closed forty task cards reads them all as closed, not the latest
   * sixteen. Nothing known of what it heard (the first time since the app started): my newest `GROUP_EDIT_CATCH_UP`.
   * A new connection hears my latest `GROUP_EDIT_RESEND` again whatever it heard: one may have come before its message
   * and been dropped. Called again while the edge is the same, it goes on from where it was.
   */
  resend(groupId: string, to: string, paced = false): Promise<void> {
    const key = resendKey(groupId, to);
    const run = (this.resending.get(key) ?? Promise.resolve()).then(() => this.resendNow(groupId, to, paced));
    const settled = run.catch(() => {}).finally(() => { if (this.resending.get(key) === settled) this.resending.delete(key); });
    this.resending.set(key, settled);
    return run;
  }

  /**
   * `paced`: the pace's timer goes on with the list of my edited messages read when the edge opened (`keptMine`), on
   * that same edge. Read again each window, 7 edges with 256 edits each to say read a history of 10,000 rows 112
   * times at a start, ~5.9 s of a CLI's engine, not 7 (agents#1679). Edits made meanwhile go live (`flush`).
   */
  private async resendNow(groupId: string, to: string, paced = false): Promise<void> {
    const key = resendKey(groupId, to), chat = chatOf(groupId);
    clearTimeout(this.resendTimers.get(key));
    this.resendTimers.delete(key);
    const open = () => this.host.edge ? this.host.edge(groupId, to) : true;
    const edge = open(), membership = this.host.membership(groupId);
    const kept = this.keptMine.get(key);
    this.keptMine.delete(key);
    if (this.stopped || edge === undefined || !membership || membership.community || !membership.members.has(to)) return;
    const mine = paced && kept?.edge === edge ? kept.mine : (await (this.host.history ? this.host.history(chat) : this.host.messages(chat)))
      // Not those under a member key I held before I was removed and invited back: the group refuses them, and each
      // took a place in the pace ahead of my edits since.
      .filter(m => m.sender === "me" && m.edit && !m.edit.pending && canEditInGroup(m) && !underOldKey(m, membership))
      .sort((a, b) => a.edit!.at - b.edit!.at || (a.id < b.id ? -1 : 1));
    const last = this.heard.get(key);
    const after = (m: StoredMessage) => !last || m.edit!.at > last.at || (m.edit!.at === last.at && m.id > last.id);
    const unheard = last ? mine.filter(after).length : Math.min(mine.length, GROUP_EDIT_CATCH_UP);
    const again = this.resentOn.get(key) === edge ? 0 : Math.min(mine.length, GROUP_EDIT_RESEND);
    this.resentOn.set(key, edge);
    const due = mine.slice(mine.length - Math.max(unheard, again));
    let pace = this.resendPace.get(key);
    if (!pace) this.resendPace.set(key, pace = new RateWindow(GROUP_EDIT_RESEND, GROUP_EDIT_RESEND_WINDOW_MS, this.now));
    for (const m of due) {
      if (this.stopped || open() !== edge) return;
      if (!pace.take()) {
        this.keptMine.set(key, { edge, mine });
        this.resendTimers.set(key, setTimeout(() => { void this.resend(groupId, to, true).catch(() => {}); }, Math.max(50, pace.wait())));
        return;
      }
      // One that cannot go (its epoch's key is gone) does not hold the others back.
      const saying = said(m);
      await this.host.send(groupId, saying, to);
      if (m.edit!.unconfirmed && this.host.taken?.(groupId, saying)) await this.confirmed(chat, m.id, m.edit!.seq);
      // Heard only when the edge that took it is still the one that was open.
      if (open() !== edge) return;
      if (after(m)) this.heard.set(key, { at: m.edit!.at, id: m.id });
    }
  }

  /**
   * A group's roster changed: what was known of the edges of members no longer in it goes (their last edge with it,
   * which `resentOn` would keep in memory for as long as the app runs). Out of the group: all of it.
   */
  membersChanged(groupId: string): void {
    const members = this.host.membership(groupId)?.members;
    this.dropResends(groupId, members && (key => !members.has(key.slice(groupId.length + 1))));
  }

  /** A group is forgotten, or the app stops: what was known of its members' edges goes with it. `gone`: those keys alone. */
  private dropResends(groupId?: string, gone?: (key: string) => boolean): void {
    const of = (key: string) => groupId === undefined || (key.startsWith(`${groupId}\n`) && (!gone || gone(key)));
    for (const [key, timer] of this.resendTimers) if (of(key)) { clearTimeout(timer); this.resendTimers.delete(key); }
    for (const key of [...this.heard.keys()]) if (of(key)) this.heard.delete(key);
    for (const key of [...this.resendPace.keys()]) if (of(key)) this.resendPace.delete(key);
    for (const key of [...this.resentOn.keys()]) if (of(key)) this.resentOn.delete(key);
    for (const key of [...this.keptMine.keys()]) if (of(key)) this.keptMine.delete(key);
  }

  /** A group is gone here: what was kept of it goes, its members' windows too (else kept for the rest of the run). */
  forget(groupId: string): void {
    clearTimeout(this.timers.get(groupId));
    this.timers.delete(groupId);
    this.known.delete(groupId);
    this.learnt.delete(groupId);
    this.healed.delete(groupId);
    this.sendPace.delete(groupId);
    for (const key of this.receivePace.keys()) if (key.startsWith(`${groupId}\n`)) this.receivePace.delete(key);
    this.dropResends(groupId);
    this.dropHeld(groupId);
    this.buffer.forget(chatOf(groupId));
  }

  /** Stops its timers; resolves once a member's card update still waiting for its pace is shown (`CardEditPacer.stop`). */
  stop(): Promise<void> {
    this.stopped = true;
    const cards = this.cards.stop();
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    this.dropResends();
    this.dropHeld();
    return cards;
  }

  private dropHeld(groupId?: string): void {
    for (const [key, timer] of this.heldTimers) if (groupId === undefined || key.startsWith(`${groupId}\n`)) { clearTimeout(timer); this.heldTimers.delete(key); }
    if (groupId === undefined) this.held.clear(); else this.held.delete(groupId);
  }
}

/**
 * A private group's removal (WISP 902 § Edits): it stands once its author left or was removed, since it only takes
 * away what the author wrote while in. The group's session checked it (signed by the author, for an epoch the author
 * and I were both in, handed on by a member). A community's member out of it edits nothing at all.
 */
function outlives(membership: { community: boolean }, edit: GroupEdit): boolean {
  return edit.rm === true && !membership.community;
}
