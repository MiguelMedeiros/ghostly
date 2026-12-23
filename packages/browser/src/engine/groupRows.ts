import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js";
import { groupMessageId, type CommunityState, type GroupMessageFrame, type GroupState } from "@ghostly/core";
import type { CommunitySeq, GroupLight, GroupLive, StoredGroup } from "../shared/types";
import type { GroupStore } from "./groups";

/**
 * A private group's record in two rows. A message sent or received changes a few fields of the group's state (my
 * sequence number, what I saw, my last frames, my texts not yet stored or said); the rest, its membership chain above
 * all, changes with a commit or a secret only. Each commit carries the whole roster and the chain is never compacted,
 * so the record grew with every join and leave, and each message wrote all of it again: 50 KB in a group of 32 just
 * made, 800 KB after 150 joins and leaves. Now a message writes the group's small row (`GroupLive`, in the settings
 * store) alone, and the record is written when the rest changes.
 *
 * An app from before reads the record alone. Each time the record is written, its `state.seq` is `SEQ_BLOCK` above
 * mine (`StoredGroup.seqReserved`), and it is written again before I send at that number: such an app sends above
 * everything I said, and the members do not drop its messages as already seen. Back here, a record whose `state.seq`
 * is not the number reserved was written by such an app since, and the small row is stale: the record counts.
 */
export const SEQ_BLOCK = 1024;

/**
 * The fields of the state the small row holds. Of `nicks`, the names of the members in the roster alone (`namesOf`):
 * the state keeps every name the group ever had (an old line keeps its author's name, and a member invited again comes
 * back under a new key), and the small row, written at each message, held all of them: 2 KB per save after 32 members,
 * 73 KB after 1,000. The others are the record's, and a change to one of them writes the record (`recordKey`).
 */
const LIVE = ["seq", "seqEpoch", "seen", "sent", "owed", "alone", "provisional", "nicks", "unsaid"] as const;

/**
 * The names `state` holds of the members in its roster (`inRoster`), or of the keys out of it, sorted by key: the same
 * names in another order are the same record.
 */
function namesOf(state: GroupState, inRoster: boolean): Record<string, string> {
  const roster = new Set(state.chain[state.chain.length - 1]?.m?.map(([key]) => key));
  return Object.fromEntries(Object.entries(state.nicks ?? {}).filter(([key]) => roster.has(key) === inRoster).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
}

/**
 * The fields of the record a row of their own holds (`GroupLight`) while nothing else of it changed: what a pin (mine
 * or a member's) and a deletion for everyone change. Each wrote the whole record, as a message did before (150 KB in a
 * group of 31 after 20 joins and leaves, 350 KB after 60). Apart from the small row: up to 500 ids each, which a message
 * would write again every time. `came` is the small row's. The same row holds the state's `relayEdits` (up to 64 frames):
 * each edit and deletion for everyone a member's app takes in changes them, and wrote the whole record too.
 *
 * And the hubs I keep for my next start (`StoredGroup.hubs`, at most eight keys): they change each time a hub goes
 * offline or comes back, and wrote the whole record each time (two hubs away 90 s every 2 minutes: 30 whole records,
 * 1.7 MB, per other hub in 30 min in a group of 31). Only read at the next start, before the beacon is: an app from
 * before, or a row it left stale, starts on the hubs of an older list, and reads the beacon as before. With them,
 * the members whose apps said they take rosters past eight (`StoredGroup.large`), noted when an edge with one first
 * comes up: a member moving to a hub it never had an edge with noted it, and wrote the whole record for that. The row
 * holds the ones noted since the record was written whole, and the list only grows: at load, the record's and the
 * row's together, so none an app from before noted in the record since is lost. And the chat list's reaction
 * (`StoredGroup.reactionShown`) and my highest reaction number (`StoredGroup.reactionsLast`), which a reaction changes,
 * and when I joined under the member key I hold now (`StoredGroup.joinedUnder`), kept from a reaction's first read.
 * And my rows with an edit to say (`StoredGroup.pendingEdits`), which each edit of mine changes: believed from this row
 * alone, as an app from before writes the record with the list it read and edits it does not note there.
 */
const LIGHT = ["pin", "removedIds", "removals", "hubs", "large", "unresolvedQuotes", "quotesIndexed", "unresolvedQuotesOverflowed", "reactionShown", "reactionsLast", "pendingEdits", "joinedUnder"] as const;

const topOf = (state: GroupState | CommunityState): string => state.chain[state.chain.length - 1]?.sig ?? "";

/** The members' edits the state keeps to hand on, by their signatures. */
const editsOf = (state: GroupState): string => (state.relayEdits ?? []).map(f => f.sig).join(" ");

/**
 * The state as its record holds it, but for `LIVE` (the names of the keys out of the roster are the record's) and
 * `relayEdits`, in one string: its frames and statements by their signatures.
 */
function recordKey(state: GroupState): string {
  const { chain, relay, relayEdits: _edits, meta, metaPast, ...rest } = state;
  for (const field of LIVE) delete (rest as Partial<GroupState>)[field];
  return JSON.stringify([rest, chain.length, chain[0]?.sig, topOf(state), relay?.map(f => f.sig), meta?.sig, metaPast?.map(m => m.sig), namesOf(state, false)]);
}

/** The record but for its state, `LIGHT` and `came` (the small row's), in one string. */
function restKey(group: StoredGroup): string {
  const { state: _state, seqReserved: _reserved, came: _came, ...rest } = group;
  for (const field of LIGHT) delete (rest as Partial<StoredGroup>)[field];
  return JSON.stringify(rest);
}

/** The row for `group`, whose record holds the members' apps in `kept` (`StoredGroup.large`) already. */
function lightOf(group: StoredGroup, kept: readonly string[]): GroupLight {
  const large = group.large?.filter(key => !kept.includes(key));
  return {
    ...(group.pin && { pin: group.pin }),
    removedIds: group.removedIds ?? [],
    removals: group.removals ?? [],
    relayEdits: group.state?.relayEdits ?? [],
    ...(group.hubs && { hubs: group.hubs }),
    ...(large?.length ? { large } : {}),
    ...(group.unresolvedQuotes && { unresolvedQuotes: group.unresolvedQuotes }),
    ...(group.quotesIndexed && { quotesIndexed: true }),
    ...(group.unresolvedQuotesOverflowed && { unresolvedQuotesOverflowed: true }),
    ...(group.reactionShown && { reactionShown: group.reactionShown }),
    ...(group.reactionsLast !== undefined && { reactionsLast: group.reactionsLast }),
    ...(group.pendingEdits && { pendingEdits: group.pendingEdits }),
    ...(group.joinedUnder && { joinedUnder: group.joinedUnder }),
  };
}

/**
 * What a record holds of `LIGHT` (`lightOf`, in one string), as their row's `of`: an app from before that took a pin, an
 * unpin or a deletion for everyone wrote the record and not their row, and changed nothing the small row's check sees.
 */
const markOf = (light: string): string => bytesToHex(sha256(utf8ToBytes(light))).slice(0, 32);

/**
 * Whether `light` was written while its record held what it holds now (its `of`), by this build or by one from before
 * a field of `lightOf` was kept there: that build's mark is over the record's fields without it. A field added to
 * `lightOf` later needs its line here, or every row written before is dropped at the first load after the update.
 */
function marks(light: GroupLight, now: GroupLight, of: string): boolean {
  if (light.of === undefined || light.of === of) return true;
  // Before when I joined was kept here.
  const { joinedUnder: _joined, ...preJoined } = now;
  if (!light.joinedUnder && light.of === markOf(JSON.stringify(preJoined))) return true;
  // Before my rows with an edit to say were.
  const { pendingEdits: _pending, ...prePending } = preJoined;
  if (light.pendingEdits === undefined && light.of === markOf(JSON.stringify(prePending))) return true;
  // Before my highest reaction number was.
  const { reactionsLast: _last, ...preLast } = prePending;
  if (light.reactionsLast === undefined && light.of === markOf(JSON.stringify(preLast))) return true;
  // Before the chat list's reaction was kept here.
  const { reactionShown: _shown, ...preShown } = preLast;
  if (!light.reactionShown && light.of === markOf(JSON.stringify(preShown))) return true;
  const { unresolvedQuotes: _quotes, quotesIndexed: _indexed, unresolvedQuotesOverflowed: _overflow, ...preQuotes } = preShown;
  if (!light.unresolvedQuotes && !light.quotesIndexed && !light.unresolvedQuotesOverflowed && light.of === markOf(JSON.stringify(preQuotes))) return true;
  // Before the members' edits were kept here: a row of this build always has them, `[]` for none.
  if (light.relayEdits) return false;
  const { relayEdits: _edits, ...before } = preQuotes;
  if (light.of === markOf(JSON.stringify(before))) return true;
  // Before the hubs and the members' apps were: a row of a build from since has its hubs, if the record had any.
  const { hubs: _hubs, large: _large, ...older } = before;
  return !light.hubs && !light.large && light.of === markOf(JSON.stringify(older));
}

/**
 * A community's the same: every message I sent wrote its whole membership history before it went (130 KB at 250
 * members, 300 KB after 300 joins and removals, about 1 MB at the chain's cap), and every second with messages coming in
 * wrote it again. The small row holds what a message changes: my counter under its commit (`seqH`), what I saw, the
 * names and the time of the frame each came from (`nickAt`), the name records that brought some (`names`), and the frames I hand on that no message row holds (`store`, `lasting`) or that are mine not yet said or heard.
 * The reservation goes by commit: `seqReserved.e` is `seqH`, and the record is written whole before I send under another.
 */
const LIVE_COMMUNITY = ["seq", "seqH", "seen", "nicks", "nickAt", "names", "store", "lasting", "unheard", "alone", "unsaid"] as const;

type CommunityLive = Pick<CommunityState, (typeof LIVE_COMMUNITY)[number]>;

/**
 * And as a private group's, the fields of `LIGHT` a row of their own holds (`GroupLight`): my highest reaction number,
 * which each reaction I send raises, the chat list's reaction, which each reaction to a line changes, the pin and the
 * quotes resolved. Each wrote the whole record. Not the deletions for everyone (`removedIds`, `removals`): they still
 * write it, so that its copy of the frames I hand on (`store`) no longer keeps a text deleted.
 */
const LIGHT_COMMUNITY = LIGHT.filter(field => field !== "removedIds" && field !== "removals");

/** A community's record but for the small row's fields, `LIGHT_COMMUNITY` and `came`, in one string: its commits, statements and secrets by their signatures and hashes. */
function communityKey(group: StoredGroup): string {
  const { community, seqReserved: _reserved, came: _came, ...rest } = group;
  for (const field of LIGHT_COMMUNITY) delete (rest as Partial<StoredGroup>)[field];
  const { chain, side, secrets, meta, metaPast, ...state } = community!;
  for (const field of LIVE_COMMUNITY) delete (state as Partial<CommunityState>)[field];
  return JSON.stringify([rest, state, chain.length, chain[0]?.sig, topOf(community!), side.map(c => c.sig), Object.keys(secrets), meta?.sig, metaPast?.map(m => m.sig)]);
}

function communityLiveOf(group: StoredGroup): GroupLive {
  const s = group.community!;
  const state: CommunityLive = { seq: s.seq, seqH: s.seqH, seen: s.seen, nicks: s.nicks, ...(s.nickAt && { nickAt: s.nickAt }), ...(s.names && { names: s.names }), store: s.store, ...(s.lasting && { lasting: s.lasting }),
    ...(s.unheard && { unheard: s.unheard }), ...(s.alone && { alone: s.alone }), ...(s.unsaid && { unsaid: s.unsaid }) };
  return { top: topOf(s), state, ...(group.came && { came: group.came }) };
}

/**
 * A community's record as written: its state then (`seq` reserved), its `communityKey`, what it holds of `LIGHT`
 * (`markOf`), the members' apps it notes (`StoredGroup.large`), and the `lightOf` written last, in the record or in
 * their row. `group`: the group the engine saved it from, whose `community` is the state it saved last (`putCommunitySeq`).
 */
interface WrittenCommunity { key: string; state: CommunityState; of: string; large: string[]; light: string; group?: StoredGroup }

/**
 * My frames (`GroupState.sent`, up to 32 and 128 KB, and `owed`, up to 224 and 512 KB) are each in a row of their own,
 * written once (`GroupStore.putGroupFrames`): the small row held all of them, and each message I sent wrote them all
 * again, 22 KB for a text of 100 B once the log was full and up to 640 KB in a burst of long ones. The small row holds
 * their order (`GroupLive.frames`) and, in its `sent`, my newest frame and the ones whose text may not be stored or said
 * yet (`unsaid`), which go in the same write as their counter. An app from before reads that `sent` alone: it hands on
 * none of my older frames, but has a log to add to.
 */
type PrivateLive = Pick<GroupState, "seq" | "seqEpoch" | "seen" | "sent" | "owed" | "alone" | "provisional" | "nicks" | "unsaid">;

const frameId = (f: GroupMessageFrame): string => `${f.e}:${f.n}`;

/** What a frame's row holds of it, in one string: a frame of a message deleted for everyone is emptied, or sealed and signed again (`GroupSession.forget`). */
const frameMark = (f: GroupMessageFrame): string => `${f.sig} ${f.xs ?? ""}`;

/** The small row's state with my frames in their order (`GroupLive.frames`), from it or from their rows. One whose row is gone is left out. */
function withFrames(live: GroupLive, rows: readonly GroupMessageFrame[] = []): PrivateLive {
  const { owed: held, ...state } = live.state as PrivateLive, order = live.frames!;
  const by = new Map([...rows, ...state.sent, ...held ?? []].map(f => [frameId(f), f]));
  const sent = order.sent.flatMap(id => by.get(id) ?? []), owed = order.owed?.flatMap(id => by.get(id) ?? []) ?? [];
  return { ...state, sent, ...(owed.length ? { owed } : {}) };
}

function liveOf(group: StoredGroup): GroupLive {
  const s = group.state!;
  return { top: topOf(s), state: { seq: s.seq, seqEpoch: s.seqEpoch, seen: s.seen, sent: s.sent, nicks: namesOf(s, true), ...(s.owed?.length ? { owed: s.owed } : {}), ...(s.alone && { alone: s.alone }), ...(s.provisional && { provisional: s.provisional }),
    // A text saved before its row is stored (`unsaid`) is saved with its counter and frame, in the same row.
    ...(s.unsaid?.length ? { unsaid: s.unsaid } : {}) },
    ...(group.came && { came: group.came }) };
}

const cameOf = (group: StoredGroup): string => JSON.stringify(group.came ?? {});

const later = (a: number | undefined, b: number | undefined) => a === undefined ? b : b === undefined ? a : Math.max(a, b);

/** What `fresh`, a `GroupLight` row written while the record held what it holds now, says over the record's (`recorded`: its `large`). */
function takeLight(group: StoredGroup, fresh: GroupLight, recorded: readonly string[]): void {
  if (fresh.pin) group.pin = fresh.pin; else delete group.pin;
  if (fresh.removedIds.length) group.removedIds = fresh.removedIds; else delete group.removedIds;
  if (fresh.removals.length) group.removals = fresh.removals; else delete group.removals;
  // Absent from a row of a build from before they were kept there: the record's count.
  if (fresh.hubs) group.hubs = fresh.hubs;
  if (fresh.large) group.large = [...new Set([...recorded, ...fresh.large])];
  if (fresh.unresolvedQuotes) group.unresolvedQuotes = fresh.unresolvedQuotes; else delete group.unresolvedQuotes;
  if (fresh.quotesIndexed) group.quotesIndexed = true; else delete group.quotesIndexed;
  if (fresh.unresolvedQuotesOverflowed) group.unresolvedQuotesOverflowed = true; else delete group.unresolvedQuotesOverflowed;
  if (fresh.reactionShown) group.reactionShown = fresh.reactionShown; else delete group.reactionShown;
  // It only has to grow: the record's, when a row from before has none.
  group.reactionsLast = later(group.reactionsLast, fresh.reactionsLast);
  if (group.reactionsLast === undefined) delete group.reactionsLast;
  // Absent from a row of a build from before it was kept there: the record's.
  if (fresh.joinedUnder) group.joinedUnder = fresh.joinedUnder;
}

/** A small row its record no longer goes with: its marks still count where they are later. */
function cameFrom(group: StoredGroup, live: GroupLive): void {
  if (live.came) group.came = { ...group.came, ...live.came, peer: later(group.came?.peer, live.came.peer), mention: later(group.came?.mention, live.came.mention) };
}

/**
 * A group's record as written: its state now (`seq` reserved), its `recordKey`, the rest of it (`restKey`), what it
 * holds of `LIGHT` (`markOf`), the members' apps it notes (`StoredGroup.large`), the members' edits written last, in the
 * record or in their row (`editsOf`), the `came` its small row holds (`cameOf`), and what the record and the `GroupLight`
 * row hold of `LIGHT` together (`lightOf`, in one string) as this run wrote them, absent until it did.
 */
interface Written { key: string; state: GroupState; rest: string; of: string; large: string[]; edits: string; came: string; light?: string }

export class GroupRows {
  private readonly written = new Map<string, Written>();
  private readonly communities = new Map<string, WrittenCommunity>();
  /** A private group's frames' rows, by group id: what each holds (`frameMark`) by its frame's `e:n`; `""` for unknown. */
  private readonly frames = new Map<string, Map<string, string>>();
  /** What the engine writes a group through, private or community: its record holds the state as it was last written whole. */
  readonly store: GroupStore;

  constructor(private readonly raw: GroupStore) {
    this.store = {
      getGroups: () => raw.getGroups(),
      putGroup: group => this.put(group),
      deleteGroup: async groupId => { this.written.delete(groupId); this.communities.delete(groupId); this.frames.delete(groupId); await raw.deleteGroup(groupId); },
      getMessages: linkId => raw.getMessages(linkId),
      ...(raw.getMessage && { getMessage: (linkId, id) => raw.getMessage!(linkId, id) }),
      ...(raw.getMessagePage && { getMessagePage: (linkId, page) => raw.getMessagePage!(linkId, page) }),
      ...(raw.getFramedMessages && { getFramedMessages: linkId => raw.getFramedMessages!(linkId) }),
      ...(raw.getMessageSummary && { getMessageSummary: (linkId, options) => raw.getMessageSummary!(linkId, options) }),
      ...(raw.getCommunitySeqs && { getCommunitySeqs: () => raw.getCommunitySeqs!() }),
      ...(raw.putCommunitySeq && { putCommunitySeq: (groupId, counter) => this.putCommunitySeq(groupId, counter) }),
      ...(raw.getGroupsLeft && { getGroupsLeft: () => raw.getGroupsLeft!() }),
      ...(raw.putGroupLeft && { putGroupLeft: left => raw.putGroupLeft!(left) }),
      ...(raw.deleteGroupLeft && { deleteGroupLeft: groupId => raw.deleteGroupLeft!(groupId) }),
    };
  }

  /**
   * At load: the state of each record that no app from before wrote since takes what its small row says, and its pin,
   * deletions for everyone, hubs, members' apps and members' edits what their row says while the record still holds of
   * them what it did when the row was written (`of`).
   */
  async load(groups: StoredGroup[]): Promise<void> {
    if (!this.raw.getGroupLive) return;
    const rows = await this.raw.getGroupLive().catch(() => new Map<string, GroupLive>());
    const lights = await this.raw.getGroupLight?.().catch(() => undefined) ?? new Map<string, GroupLight>();
    const frames = await this.raw.getGroupFrames?.().catch(() => undefined) ?? new Map<string, GroupMessageFrame[]>();
    // The rows a group's next save deletes when its state no longer holds their frames: a record that counts over its
    // small row, or a small row of an app from before, holds its own log.
    for (const [id, rows] of frames) this.frames.set(id, new Map(rows.map(f => [frameId(f), frameMark(f)])));
    for (const group of groups) {
      const live = rows.get(group.id), state = group.state, held = group.seqReserved;
      if (live && group.community) { this.loadCommunity(group, live, lights.get(group.id)); continue; }
      if (!state || group.community) continue;
      // An app from before wrote the record since: it may have stored rows of mine above what was read of them once, and
      // edited some of mine without noting them (read whole once).
      if (!live) { delete state.rowHigh; delete group.pendingEdits; continue; }
      const row = live.state as Pick<GroupState, "seq" | "seqEpoch">;
      if (!held || held.e !== state.seqEpoch || held.n !== state.seq || live.top !== topOf(state) || row.seqEpoch !== state.seqEpoch || !(row.seq <= state.seq)) {
        cameFrom(group, live);
        delete state.rowHigh;
        delete group.pendingEdits;
        continue;
      }
      // Written with the record and each time `came` changed since: a mark taken back (`unmark`) stays back.
      if (live.came) group.came = live.came; else delete group.came;
      const recorded = group.large ?? [], now = lightOf(group, recorded), of = markOf(JSON.stringify(now));
      // Else an app from before took a pin, a deletion, other hubs or an edit since, from the record: the record counts.
      const light = lights.get(group.id), fresh = light && marks(light, now, of) ? light : undefined;
      if (fresh) takeLight(group, fresh, recorded);
      // From this build's light row alone: the record's may be one an app from before wrote back since (`LIGHT`).
      if (fresh?.pendingEdits) group.pendingEdits = fresh.pendingEdits; else delete group.pendingEdits;
      const merged = { ...state };
      for (const field of LIVE) delete (merged as Partial<GroupState>)[field];
      // The names of the keys out of the roster from the record, the row's over them: a row of a build from before holds
      // every name, a newer one than the record's included.
      const nicks = { ...namesOf(state, false), ...live.state.nicks };
      const said = live.frames ? withFrames(live, frames.get(group.id)) : live.state;
      group.state = Object.assign(merged, said, { nicks }, fresh?.relayEdits && { relayEdits: fresh.relayEdits });
      this.written.set(group.id, { key: recordKey(state), state: structuredClone(state), rest: restKey(group), of, large: recorded, edits: editsOf(group.state), came: cameOf(group) });
    }
  }

  /** A community's record and its small row, as `load` does a private group's. */
  private loadCommunity(group: StoredGroup, live: GroupLive, light: GroupLight | undefined): void {
    const state = group.community!, held = group.seqReserved, row = live.state as CommunityLive;
    // Else an app from before wrote the record since: it sent under another commit or past the numbers reserved, or took a commit.
    if (!held || held.e !== state.seqH || held.n !== state.seq || live.top !== topOf(state) || row.seqH !== state.seqH || !(row.seq <= state.seq)) {
      cameFrom(group, live);
      return;
    }
    if (live.came) group.came = live.came; else delete group.came;
    const merged = { ...state };
    for (const field of LIVE_COMMUNITY) delete (merged as Partial<CommunityState>)[field];
    // A row of a build from before holds no `nickAt` or `names`: the record's.
    group.community = Object.assign(merged, state.nickAt && { nickAt: state.nickAt }, state.names && { names: state.names }, row);
    // Else an app from before took a reaction or a pin since, from the record: the record counts. No build wrote this
    // row for a community before this one.
    const recorded = group.large ?? [], of = markOf(JSON.stringify(lightOf(group, recorded)));
    if (light?.of === of) takeLight(group, light, recorded);
    this.communities.set(group.id, { key: communityKey(group), state: structuredClone(state), of, large: recorded, light: JSON.stringify(lightOf(group, recorded)) });
  }

  /**
   * A community's write: its small row alone while the rest of the record is what was written whole and I send below the
   * numbers it reserves under the same commit, and the `GroupLight` row when one of `LIGHT_COMMUNITY` changed; else the
   * record too, reserving the next block.
   */
  private async putCommunity(group: StoredGroup, from = group): Promise<void> {
    const state = group.community!, was = this.communities.get(group.id);
    const light = lightOf(group, was?.large ?? []), changed = JSON.stringify(light) !== was?.light;
    if (was && was.state.seqH === state.seqH && state.seq <= was.state.seq && was.key === communityKey(group) && (!changed || this.raw.putGroupLight)) {
      // Taken before the writes: a save while they are on their way compares with what they write, not with the row before.
      const held = JSON.stringify(light);
      if (changed) was.light = held;
      try {
        await this.raw.putGroupLive!(group.id, communityLiveOf(group));
        if (changed) await this.raw.putGroupLight!(group.id, { ...light, of: was.of });
      } catch (error) {
        // Not kept: the next save writes their row again.
        if (changed && was.light === held) was.light = "";
        throw error;
      }
      return;
    }
    // A copy: the session goes on changing the state it holds before it saves it. The record holds all of `LIGHT`, and
    // its `GroupLight` row goes with this write.
    const large = group.large ?? [], whole = JSON.stringify(lightOf(group, large));
    const written: WrittenCommunity = { key: communityKey(group), state: { ...structuredClone(state), seq: state.seq + SEQ_BLOCK }, of: markOf(whole), large, light: whole, group: from };
    this.communities.set(group.id, written);
    try {
      await this.raw.putGroup({ ...group, community: written.state, seqReserved: { e: state.seqH, n: written.state.seq } }, communityLiveOf(group));
    } catch (error) {
      // Not kept: the record still reserves what it did before, and the next write is whole again.
      if (this.communities.get(group.id) === written) this.communities.delete(group.id);
      throw error;
    }
  }

  /**
   * A fleeting frame's counter (`CommunitySeq`): its row alone while it stays below the numbers the record reserves under
   * the same commit; past them, the record again with the next block, as a message's write, so that an app from before
   * still sends above every number spent.
   */
  private async putCommunitySeq(groupId: string, counter: CommunitySeq): Promise<void> {
    const was = this.communities.get(groupId), group = was?.group;
    if (!was || (was.state.seqH === counter.seqH && counter.seq <= was.state.seq) || group?.community?.seqH !== counter.seqH) return this.raw.putCommunitySeq!(groupId, counter);
    await this.putCommunity({ ...group, community: { ...group.community, seq: Math.max(group.community.seq, counter.seq) } }, group);
  }

  /**
   * A session's save: its small row alone while the rest of its state is what the record holds, and the members' edits'
   * row when they changed; else the record too.
   */
  async save(group: StoredGroup): Promise<void> {
    if (group.community) return this.put(group);
    const written = this.written.get(group.id), state = group.state!, edits = editsOf(state);
    if (this.raw.putGroupLive && written && holds(written.state, written.key, state, group.removedIds) && (edits === written.edits || this.raw.putGroupLight)) {
      await this.raw.putGroupLive(group.id, await this.liveRow(group));
      written.came = cameOf(group);
      if (edits === written.edits) return;
      const light = lightOf(group, written.large), held = JSON.stringify(light);
      // Taken before the write: a save while it is on its way compares with what it writes, not with the row before it.
      written.light = held;
      try { await this.raw.putGroupLight!(group.id, { ...light, of: written.of }); } catch (error) { if (written.light === held) delete written.light; throw error; }
      written.edits = edits;
      return;
    }
    await this.put(group);
  }

  private async put(group: StoredGroup): Promise<void> {
    const state = group.state;
    if (!this.raw.putGroupLive) return this.raw.putGroup(group);
    if (group.community) return this.putCommunity(group);
    // Out of the group, or not in it yet: no small row.
    if (!state) { this.written.delete(group.id); this.communities.delete(group.id); this.frames.delete(group.id); return this.raw.putGroup(group, null); }
    const was = this.written.get(group.id);
    if (was && holds(was.state, was.key, state, group.removedIds)) {
      const rest = restKey(group);
      // Only a pin, a deletion for everyone, the hubs, a member's app noted or the members' edits changed: their row alone,
      // the record stays as it is. Not even that when none of them did: a message synced from my other device moves the
      // group's `came` alone, and wrote up to 500 deletions, 64 edits and 500 quotes again each time.
      if (rest === was.rest && this.raw.putGroupLight) {
        const light = lightOf(group, was.large), held = JSON.stringify(light);
        if (held !== was.light) {
          // Taken before the write, as in `save`.
          was.light = held;
          try { await this.raw.putGroupLight(group.id, { ...light, of: was.of }); } catch (error) { if (was.light === held) delete was.light; throw error; }
        }
        was.edits = editsOf(state);
        // A mark taken back with them (`unmark`): the small row says so.
        const came = cameOf(group);
        if (came !== was.came) { await this.raw.putGroupLive(group.id, await this.liveRow(group)); was.came = came; }
        return;
      }
      // The record holds the edits as they are now, with the rest of the state as it holds it.
      const record = { ...group, state: { ...was.state, relayEdits: state.relayEdits }, seqReserved: { e: was.state.seqEpoch, n: was.state.seq } };
      await this.whole(group, record, was);
      Object.assign(was, { rest, large: record.large ?? [], edits: editsOf(state), came: cameOf(group) });
      return;
    }
    // A copy: the session goes on changing the state it holds (a commit pushed on its chain) before it saves it.
    // `of`: `whole` sets it.
    const written: Written = { key: recordKey(state), state: { ...structuredClone(state), seq: state.seq + SEQ_BLOCK }, rest: restKey(group), of: "", large: group.large ?? [], edits: editsOf(state), came: cameOf(group) };
    this.written.set(group.id, written);
    try {
      await this.whole(group, { ...group, state: written.state, seqReserved: { e: state.seqEpoch, n: written.state.seq } }, written);
    } catch (error) {
      // Not kept: the record still reserves what it did before, and the next save writes it whole again.
      if (this.written.get(group.id) === written) this.written.delete(group.id);
      throw error;
    }
  }

  /**
   * A private group's small row, its frames' rows written first: those of the frames it does not hold that have none
   * yet, or one holding them as they were before a deletion for everyone (`frameMark`), and the rows of the frames its
   * state no longer has deleted. A store without them: the small row holds the whole log, as before.
   */
  private async liveRow(group: StoredGroup): Promise<GroupLive> {
    const live = liveOf(group), s = group.state!;
    if (!this.raw.putGroupFrames) return live;
    const newest = s.sent[s.sent.length - 1], unsaid = new Set(s.unsaid);
    const inline = (f: GroupMessageFrame) => f === newest || unsaid.has(frameId(f));
    const rows = this.frames.get(group.id) ?? new Map<string, string>(), apart = [...s.sent, ...s.owed ?? []].filter(f => !inline(f));
    const put = apart.filter(f => rows.get(frameId(f)) !== frameMark(f)), wanted = new Set(apart.map(frameId));
    const drop = [...rows.keys()].filter(id => !wanted.has(id));
    if (put.length || drop.length) {
      // Taken before the write: a save while it is on its way writes the small row with the frames it writes.
      for (const f of put) rows.set(frameId(f), frameMark(f));
      for (const id of drop) rows.delete(id);
      this.frames.set(group.id, rows);
      try {
        await this.raw.putGroupFrames(group.id, put, drop);
      } catch (error) {
        // Not kept: the next save writes them again, or deletes them.
        for (const id of [...put.map(frameId), ...drop]) rows.set(id, "");
        throw error;
      }
    }
    const { owed: _all, ...state } = live.state as PrivateLive, owed = s.owed?.filter(inline) ?? [];
    return { ...live, state: { ...state, sent: s.sent.filter(inline), ...(owed.length ? { owed } : {}) },
      frames: { sent: s.sent.map(frameId), ...(s.owed?.length ? { owed: s.owed.map(frameId) } : {}) } };
  }

  /**
   * The record written whole as `record`, with the small row, and its `GroupLight` row deleted: the record holds the pin,
   * the deletions, the hubs, the members' apps and the members' edits again (`written.of`). One that changed while it was
   * being written goes to its row again after it.
   */
  private async whole(group: StoredGroup, record: StoredGroup, written: Written): Promise<void> {
    const kept = record.large ?? [], light = JSON.stringify(lightOf(record, kept)), of = markOf(light);
    written.of = of;
    delete written.light;
    await this.raw.putGroup(record, await this.liveRow(group));
    // My rows with an edit to say are believed from the row alone (`load`).
    const now = lightOf(group, kept), held = JSON.stringify(now);
    if (this.raw.putGroupLight && (held !== light || group.pendingEdits)) await this.raw.putGroupLight(group.id, { ...now, of });
    // The record holds the rest, the row (deleted with the record's write, or written again) what it does not.
    written.light = held;
  }
}

/**
 * Another profile's groups as its engine would load them, each record with its small row (`ProfilePeek`): what it took
 * of a community since its record was last written whole is in the row alone. Reads only.
 */
export async function withRows(groups: StoredGroup[], rows: Map<string, GroupLive>): Promise<void> {
  const refused = async () => { throw new Error("Reads only"); };
  await new GroupRows({ getGroups: async () => groups, putGroup: refused, deleteGroup: refused, getMessages: async () => [], getGroupLive: async () => rows }).load(groups);
}

/**
 * Whether a record holding `written` (its `recordKey` `key`) holds `state` too, but for what the small row says. Not
 * when it keeps a frame of mine whose message was deleted for everyone since (`removedIds`): the record is written whole
 * only when the rest changes, so its copy of my last frames kept that text, readable with the secrets beside it, long
 * after the small row's no longer did (`message delete --purge` promises it leaves the profile's folder).
 */
function holds(written: GroupState, key: string, state: GroupState, removedIds: readonly string[] = []): boolean {
  return written.seqEpoch === state.seqEpoch && state.seq <= written.seq && key === recordKey(state) && !keepsRemoved(written, removedIds, state);
}

/**
 * Whether `state` keeps the text of a frame of mine whose message (its first place, for one said again) is in `removedIds`,
 * or a frame of mine `now` holds sealed again (a reply's line of a message deleted for everyone, `GroupSession.forget`).
 */
function keepsRemoved(state: GroupState, removedIds: readonly string[], now: GroupState): boolean {
  if (state.sent.some(f => f.c && now.sent.some(g => g.e === f.e && g.n === f.n && g.xs !== f.xs))) return true;
  if (!removedIds.length) return false;
  return state.sent.some(f => f.c && removedIds.includes(f.o ? groupMessageId(f.s, f.o.e, f.o.n) : groupMessageId(f.s, f.e, f.n)));
}
