import {
  COMMUNITY_TOPOLOGY, MESH_HUBS, REACTION_LIMITS, ReactionWindow, beaconKeys, isDiscoveryBudgetError, beaconRecords, hubRank, lobbyKeys, lobbyRecords, mayBeHub, meshHubs, mergeBeacon, mergeLobby, pickMeshHubs, readBeacon, readLobby, rosterHas, sinceRepeat,
  type GhostRecord, type GroupCommit, type GroupEdgeFrame, type GroupReactedFrame, type GroupSession, type Hub, type WireReaction,
} from "@ghostly/core";
import type { StoredGroup } from "../shared/types";
import type { GroupsHost } from "./groups";
import { HubClocks } from "./hubClocks";

/** What `MeshHubs` needs of `Groups`: a group as stored, and saving it (what it records: hubs used, apps without hubs). */
export interface MeshHubsStore {
  stored(groupId: string): StoredGroup | undefined;
  save(group: StoredGroup): void;
}

/**
 * How often a private group's hubs are looked for and said (WISP 902 · Group Mesh § Hubs). Every read and write here
 * is a background request: on public relays they spend part of the 20 background requests a minute an app allows
 * itself, and little of it. A member reads the beacon once a minute; a hub republishes its entry every 30 s (a read
 * and a write), as a community hub does, since an entry is stale after 90 s.
 */
export interface MeshHubTimings {
  /** A member that is not a hub reads the beacon this often (a hub reads it when it republishes). */
  beaconReadMs: number;
  beaconEveryMs: number;
  /** A hub polls its lobby every `lobbyPollMs` for `lobbyBusyMs` after someone new asked there, else every `lobbyIdlePollMs`. */
  lobbyPollMs: number;
  lobbyIdlePollMs: number;
  lobbyBusyMs: number;
  /** A member refreshes its request in a hub's lobby this often until the hub's edge is up. */
  lobbyWriteMs: number;
  /** A hub that has not taken me this long is avoided a while (another is picked). */
  hubWaitMs: number;
  /** A hub keeps the edge to a member of its own this long after it went down (so a member back soon finds it). */
  memberGoneMs: number;
  /** On start, edges wait this long for the first reading of the beacon (a large group does not open every edge at once). */
  firstReadMs: number;
  /** A hub missing from the beacon still counts this long: a reading that missed it, a commit that moved the beacon. */
  graceMs: number;
  /** The admin and a member it just admitted keep their edge this long, hubs or not (the welcome, the first sync). */
  keepMetMs: number;
  /** A hub says whom it reaches (`group-reach`) at most this often. */
  reachEveryMs: number;
  /** A member no hub has reached this long is said in a hub's `group-reach` (`u`), and gets its stand-ins' edges. */
  standInAfterMs: number;
}
export const MESH_HUB_TIMINGS: MeshHubTimings = {
  beaconReadMs: 60_000, beaconEveryMs: COMMUNITY_TOPOLOGY.beaconEveryMs, lobbyPollMs: 6_000, lobbyIdlePollMs: 30_000, lobbyBusyMs: 60_000, lobbyWriteMs: 20_000,
  hubWaitMs: 60_000, memberGoneMs: 5 * 60_000, firstReadMs: 30_000, graceMs: 3 * 60_000, keepMetMs: 2 * 60_000, reachEveryMs: 5_000,
  standInAfterMs: 30_000,
};

/** A hub says whom it reaches this often even when nothing changed: members that cannot read the beacon learn it is one. */
const REACH_AGAIN_MS = 60_000;
/** A member's `group-reach` is taken at most this often (a hub says it at most every `reachEveryMs`, and once to an edge that opens). */
const REACH_HEARD_MS = 1_000;
/** Signed reactions a hub keeps to say again to a member whose edge opens. */
const REACTIONS_KEPT = 64;
/** Members' reactions whose number I keep, per group, so another hub's copy of one I took costs no signature check. */
const REACTIONS_TAKEN = 256;
/** How long the edge to a member a commit took out stays, for that commit to reach it. */
const GONE_LINGER_MS = 15_000;
/**
 * Two readings of the beacon no further apart than this say when an entry that moved between them was written
 * (`HubClocks`): a member reads it once a minute (`beaconReadMs`), and a little late at times. Half of it stays under
 * the 45 s by which two clocks must differ before an entry is moved, so clocks that agree are never moved.
 */
const HUB_CLOCK_READ_GAP_MS = 75_000;
/**
 * A member steps up as a hub only while the beacon lists fewer fresh hubs than `maxHubs` less this. At `maxHubs` less
 * one, one entry crossing its freshness (a hub whose write the budget held a while) brought a member back up, which
 * pushed another out, and so on: 14-20 hubs of 20 members for minutes (agents#1691).
 */
const STEP_UP_MARGIN = 2;
/**
 * Too few hubs: a member steps up after a delay of its own, under this (the same for its key and epoch), and only on a
 * reading made after it. Every member read the same short beacon in the same minute and stepped up together.
 */
const STEP_UP_DELAY_MS = 60_000;
/** The longest a write of my entry waits for the budget it was told of: within an entry's freshness (90 s). */
const PUBLISH_WAIT_MAX_MS = 30_000;
/** Members that keep an edge for a member no hub reaches (WISP 902 · Group Mesh § Hubs, Stand-ins). */
export const STAND_INS = MESH_HUBS.hubsPerMember;
/** The most members one member stands in for at a time: what a hub's `u` can cost a member's relays, however long it is. */
export const STAND_IN_MAX = 4;
/** The most members a hub says nobody reaches (`u`), the latest lost first; a longer `u` is not taken. */
export const UNREACHED_SAID = 16;

/**
 * Who stands in for whom (WISP 902 · Group Mesh § Hubs, Stand-ins): the members nobody reaches, in key order, each get
 * the first `STAND_INS` of `standing` by rendezvous rank for their key (`hubRank`, as hubs are ranked) that do not stand
 * in for `STAND_IN_MAX` members already. Every member reads the same roster and the same `u`, so each works out the
 * same answer on its own. Keyed by stand-in, the members it keeps an edge for.
 */
export function standInDuty(lost: readonly string[], standing: readonly string[]): Map<string, string[]> {
  const duty = new Map<string, string[]>();
  for (const subject of [...new Set(lost)].sort()) {
    const rank = new Map(standing.map(key => [key, hubRank(subject, key)]));
    const order = [...rank.keys()].filter(key => key !== subject).sort((a, b) => { const ra = rank.get(a)!, rb = rank.get(b)!; return ra < rb ? 1 : ra > rb ? -1 : 0; });
    let taken = 0;
    for (const key of order) {
      if (taken === STAND_INS) break;
      const mine = duty.get(key) ?? [];
      if (mine.length >= STAND_IN_MAX) continue;
      duty.set(key, [...mine, subject]);
      taken++;
    }
  }
  return duty;
}

/** What a hub says to its edges: the members it has an edge up with, the members whose apps take no hubs, and those nobody reaches. */
export interface GroupReachFrame { t: "group-reach"; g: string; k: string[]; v?: string[]; l?: string[]; u?: string[] }

/** Per private group, in memory: its hubs as this device sees and plays them. */
interface HubLive {
  started: number;
  /** The epoch whose beacon I read (the beacon moves with every commit). */
  epoch: number;
  /** The beacon's hubs, each entry in this app's time (`HubClocks.inMyTime`). */
  beacon: Hub[];
  /** Each hub's clock as its entry showed it, and my key in the group (whose entry is mine, never moved). */
  clocks: HubClocks;
  me: string;
  firstRead: boolean;
  /** The beacon of this epoch was read (or written): until then `beacon` says nothing, and nobody becomes a hub on it. */
  epochRead: boolean;
  lastRead: number;
  lastWrite: number;
  lastTry: number;
  /** As a hub: no write of my entry before then (the relays' budget held the last one, or the read it needs, back). */
  publishAfter: number;
  /** When that hold began: one dated after now began before the device clock went back, and is over. */
  publishHeldAt: number;
  /** When a relay last answered my read of the beacon (or took my write of it): a held read answers an old packet. */
  readAt: number;
  /** Too few hubs: I step up no sooner than this, and on a reading made since (0 while there are enough). */
  stepUpAt: number;
  hub: boolean;
  hubSince: number;
  /** As a hub: members whose edge is mine → when it was last up (or they asked in my lobby). */
  members: Map<string, number>;
  lastLobbyPoll: number;
  lobbyBusyUntil: number;
  /** As a member: the hubs I keep edges with, and my requests in their lobbies. */
  myHubs: string[];
  lobbyWrites: Map<string, number>;
  hubWaits: Map<string, number>;
  avoided: Map<string, number>;
  hubsUp: Set<string>;
  /** Hubs as last seen in the beacon, fresh: an edge to one stays a while after a reading misses it. */
  seenHubs: Map<string, number>;
  /**
   * Members that said they are hubs (`group-reach`) where no reading showed them, when last heard: counted when stepping
   * up or down (a hub whose writes the relays' budget held back is still one), and hubs to me only before any reading
   * of this epoch's beacon.
   */
  claimed: Map<string, number>;
  /** What each hub said it reaches. */
  reach: Map<string, Set<string>>;
  /** What each hub in the beacon said the hubs it hears from reach (`v`): whom I reach through it, a hub further. */
  reachVia: Map<string, Set<string>>;
  /** What each hub in the beacon said of its own edges' apps taking no hubs (`l`): in memory, while that hub counts. */
  reachLegacy: Map<string, Set<string>>;
  /** When each member's last `group-reach` was taken. */
  reachHeard: Map<string, number>;
  /** Members whose own edge here said their app takes part in hubs: no hub says otherwise of them. */
  takesHubs: Set<string>;
  sentReach: string;
  lastReach: number;
  /** Members met over an admission: their edge is kept until then. */
  met: Map<string, number>;
  /** Edges to open expecting the other side at once (it asked in my lobby, or I asked in its). */
  expect: Set<string>;
  /** The hubs recorded last time (`StoredGroup.hubs`) count as seen, once, when the group is first looked at. */
  primed: boolean;
  /** How many edges the last `wanted` asked for: what paces them. */
  wantedSize: number;
  /** Members a commit just took out: their edge stays a moment, for the commit that tells them (a hub passes it on). */
  gone: Map<string, number>;
  /** As a hub: the signed reactions I passed on, the latest per member and message, said again to a member back. */
  reactions: Map<string, GroupReactedFrame>;
  /**
   * The newest number of each member's reaction I took, per message (the latest `REACTIONS_TAKEN`): over that member's
   * edge, or a hub's copy whose signature held. Nothing else goes in, so a copy no newer is one I have.
   */
  taken: Map<string, number>;
  /** As a hub: the reactions passed on per window from each member, as a member takes them (`REACTION_LIMITS.receive`). */
  reactionPace: Map<string, ReactionWindow>;
  /**
   * As a hub: each member's reactions past its window (`reactionPace`), the highest numbers (`REACTION_LIMITS.receive`
   * of them), passed on highest first as it has room, each with the edge it came on.
   */
  reactionsWaiting: Map<string, Map<string, { from: string; frame: GroupReactedFrame }>>;
  /** As a hub: the edges it keeps (every other member), held for it in the budget of connections while they open. */
  need: number;
  /** Members that said on their own edge that they leave (`group-bye`): no hub of mine, whatever the beacon says, until the commit takes them out. */
  departed: Set<string>;
  /** As a hub: members neither I nor any hub I hear from reaches, since when (`nobodyReaches`). */
  unreached: Map<string, number>;
  /** What each hub said nobody reaches (`u`): in memory, while that hub counts. */
  reachNone: Map<string, Set<string>>;
  /** The stand-in duty last worked out (`standInDuty`), for which members nobody reaches and which standing: mine of it. */
  standFor: { at: string; mine: string[] };
}

/**
 * The hubs of the private groups this device is in (WISP 902 · Group Mesh § Hubs): whether a group runs on hubs, who
 * they are (the community's sealed beacon and lobbies, under the epoch's rendezvous secret), whether I am one, which
 * edges that asks for, and passing frames on as a hub. `Groups` owns the sessions and the edges; this decides.
 */
export class MeshHubs {
  private readonly live = new Map<string, HubLive>();

  constructor(private readonly host: GroupsHost, private readonly groups: MeshHubsStore, private readonly timings: MeshHubTimings = MESH_HUB_TIMINGS) {}

  /**
   * The hubs I kept edges with when the app last ran count as seen now: until the beacon is read (the relays' budget
   * may hold that back), and for a while after, they are where my edges go, rather than every member at once.
   */
  private prime(live: HubLive, group: StoredGroup, now: number): void {
    if (live.primed) return;
    live.primed = true;
    for (const key of group.hubs ?? []) if (!live.seenHubs.has(key)) live.seenHubs.set(key, now);
  }

  /** This app takes part in hubs at all: an app that does not (`hubs: false`) keeps the full mesh, as before revision 0.12. */
  get enabled(): boolean { return this.host.meshHubs?.() !== false; }
  private get staysOnline(): boolean { return !!this.host.staysOnline?.(); }

  private get(groupId: string, now: number): HubLive {
    let live = this.live.get(groupId);
    if (!live) {
      const clocks = new HubClocks(() => live!.me, HUB_CLOCK_READ_GAP_MS);
      this.live.set(groupId, (live = { started: now, epoch: -1, beacon: [], clocks, me: "", firstRead: false, epochRead: false, lastRead: 0, lastWrite: 0, lastTry: 0, publishAfter: 0, publishHeldAt: 0, readAt: 0, stepUpAt: 0, hub: false, hubSince: 0,
      members: new Map(), lastLobbyPoll: 0, lobbyBusyUntil: 0, myHubs: [], lobbyWrites: new Map(), hubWaits: new Map(), avoided: new Map(), hubsUp: new Set(),
      seenHubs: new Map(), claimed: new Map(), reach: new Map(), reachVia: new Map(), reachLegacy: new Map(), reachHeard: new Map(), takesHubs: new Set(), sentReach: "", lastReach: 0, met: new Map(), expect: new Set(), wantedSize: 0, primed: false, gone: new Map(), reactions: new Map(), taken: new Map(), reactionPace: new Map(), reactionsWaiting: new Map(), need: 0, departed: new Set(), unreached: new Map(), reachNone: new Map(), standFor: { at: "", mine: [] } }));
    }
    return live;
  }

  forget(groupId: string): void { this.live.delete(groupId); }

  /**
   * The edges this app may keep in a group, within its budget of connections (WISP 902 · Group Mesh § Hubs, Budget):
   * what the other groups' links do not hold, less what the groups I am a hub of still have to open. Undefined for an
   * app without a budget. What this group holds itself does not count: a hub that stepped down would fit again at once.
   */
  room(groupId: string): number | undefined {
    const room = this.host.peerRoom?.(groupId);
    if (room === undefined) return undefined;
    let held = 0;
    for (const [g, live] of this.live) if (g !== groupId && live.hub) held += Math.max(0, live.need - this.host.edges(g).size);
    return Math.max(0, room - held);
  }

  /** Being a hub of this group, an edge with every other member, fits in this app's budget. Always, without one. */
  fits(groupId: string, session: GroupSession): boolean {
    const room = this.room(groupId);
    return room === undefined || session.others.length <= room;
  }

  /**
   * The edges to keep in a group: what the hubs ask for (every member, in a full mesh), within the budget. Past it, the
   * most useful first, and the rest are not opened (or close): the hubs I count on, the admin, members met a moment
   * ago, edges already up, then the others in a fixed order. A 1:1 chat or a call opened later still finds room.
   */
  edgesWanted(groupId: string, session: GroupSession, group: StoredGroup, now: number): Set<string> {
    const wanted = this.wanted(groupId, session, group, now) ?? new Set(session.others);
    const room = this.room(groupId);
    if (room === undefined || wanted.size <= room) return wanted;
    const live = this.live.get(groupId), edges = this.host.edges(groupId);
    const hubs = new Set([...live?.myHubs ?? [], ...this.large(session) ? this.hubs(groupId, session, now) : []]);
    const rank = (key: string) => hubs.has(key) ? 0 : key === session.admin ? 1 : (live?.met.get(key) ?? 0) > now ? 2
      : edges.has(key) && this.host.linkReady(edges.get(key)!) ? 3 : 4;
    return new Set([...wanted].sort((a, b) => rank(a) - rank(b) || (a < b ? -1 : a > b ? 1 : 0)).slice(0, room));
  }

  /** Large enough for hubs: past the threshold, and this app takes part. */
  large(session: GroupSession): boolean { return this.enabled && session.roster.length > MESH_HUBS.threshold; }

  /** I am a hub of this group now. */
  isHub(groupId: string): boolean { return !!this.live.get(groupId)?.hub; }

  /** The hubs I count on: fresh in the beacon, or seen there a moment ago; in the roster, not excluded, not me. */
  hubs(groupId: string, session: GroupSession, now: number): string[] {
    const live = this.live.get(groupId);
    if (!live || !this.large(session)) return [];
    const policy = session.hubPolicy, inRoster = (key: string) => rosterHas(session.roster, key);
    const out = new Set(this.listed(live, session, now).map(h => h.key));
    for (const [key, at] of live.seenHubs) if (now - at <= this.timings.graceMs && key !== session.myKey && inRoster(key) && !policy.no.includes(key) && !live.departed.has(key)) out.add(key);
    // Before any reading of this epoch's beacon (my relays' budget spent), a hub on its own word: the reading decides.
    if (!live.epochRead) for (const [key, at] of live.claimed) if (now - at <= this.timings.graceMs && inRoster(key) && !policy.no.includes(key) && !live.departed.has(key)) out.add(key);
    return [...out];
  }

  /** The beacon's hubs a member counts on (`meshHubs`), but those that said they leave. */
  private listed(live: HubLive, session: GroupSession, now: number): Hub[] {
    return meshHubs(live.beacon, session.myKey, session.hubPolicy, key => rosterHas(session.roster, key), now).filter(h => !live.departed.has(h.key));
  }

  /**
   * A member said that it leaves, on its own edge or in a signed bye a hub passed on: if it was a hub, it is none from now
   * on, rather than until the beacon forgets it and its grace runs out (the commit that takes it out may have no other way
   * here), and it stands in for nobody. True when a hub went.
   */
  departs(groupId: string, key: string): boolean {
    const live = this.live.get(groupId);
    if (!live || live.departed.has(key)) return false;
    live.departed.add(key);
    const was = live.seenHubs.delete(key) || live.myHubs.includes(key) || live.beacon.some(h => h.key === key);
    live.reach.delete(key);
    live.reachVia.delete(key);
    live.reachLegacy.delete(key);
    live.reachNone.delete(key);
    live.claimed.delete(key);
    live.hubsUp.delete(key);
    live.myHubs = live.myHubs.filter(k => k !== key);
    return was;
  }

  /** As a hub that leaves the group: out of the beacon on my way, while the session can still write it. */
  async stepDown(groupId: string, session: GroupSession, now: number): Promise<void> {
    const live = this.live.get(groupId);
    if (!live?.hub) return;
    live.hub = false; live.members.clear();
    await this.publish(groupId, session, live, now, false).catch(() => {});
  }

  /** The group runs on hubs: it is large, and I am a hub or know of one. Else it is the full mesh. */
  active(groupId: string, session: GroupSession, now: number): boolean {
    return this.large(session) && (this.isHub(groupId) || this.hubs(groupId, session, now).length > 0);
  }

  /** A member admitted a moment ago, or the admin that admitted me: our edge stays a while, hubs or not. */
  met(groupId: string, key: string, now: number): void { this.get(groupId, now).met.set(key, now + this.timings.keepMetMs); }

  /**
   * A commit took these members out. Their edges close a little later, not at once: as a hub, the commit that tells
   * them is passed on after the session applied it, and nobody else may have an edge with them.
   */
  removed(groupId: string, keys: string[], now: number): void {
    const live = this.live.get(groupId);
    if (live) for (const key of keys) live.gone.set(key, now + GONE_LINGER_MS);
  }

  /** An edge `Groups` opens now should look fast for the other side (it asked me, or I asked it). */
  takeExpect(groupId: string, key: string): boolean { return !!this.live.get(groupId)?.expect.delete(key); }

  /**
   * The members this device keeps edges with, or null for every member (the full mesh: a group of 16 or fewer, no hub
   * anywhere, or an app without hubs). With hubs, a hub keeps an edge with every member; a member with its hubs. The
   * admin keeps edges with members whose apps take no hubs too (they would wait for a message to ask for the secret a
   * hub cannot seal for them).
   */
  wanted(groupId: string, session: GroupSession, group: StoredGroup, now: number): Set<string> | null {
    if (session.status !== "active" || !this.large(session)) return null;
    const live = this.get(groupId, now), me = session.myKey;
    this.prime(live, group, now);
    const out = new Set<string>();
    for (const [key, until] of live.met) if (until > now) out.add(key); else live.met.delete(key);
    const legacy = this.legacy(groupId, session, group, live, now);
    if (!live.firstRead && now - live.started < this.timings.firstReadMs) {
      // Before the first reading of the beacon: the edges there are, whom I just met and the hubs I used last; nothing
      // closed (the group just grew past the threshold), and not every other edge opened at once (the app just started).
      for (const key of [...this.host.edges(groupId).keys(), ...group.hubs ?? []]) out.add(key);
    } else {
      const hubs = this.hubs(groupId, session, now);
      if (!live.hub && !hubs.length) { live.wantedSize = session.others.length; return null; }
      if (live.hub) {
        // A hub is there for everyone: an edge with every member, as in a full mesh. A member that has not read the
        // beacon (its relays' budget spent on the edges of a full mesh) still reaches it, and learns from it that it is
        // one (`group-reach`). The lobby only makes it look fast for those that asked.
        for (const key of session.others) out.add(key);
      } else if (!live.myHubs.length) {
        // Hubs known, none picked yet (the epoch's secret, which the lobbies need, has not arrived): nothing closes,
        // and the known hubs are dialed, rather than being left with no edge at all.
        for (const key of [...this.host.edges(groupId).keys(), ...hubs]) out.add(key);
      } else {
        for (const key of live.myHubs) out.add(key);
        // An admin on an app without hubs cannot be reached through them for a leave (it drops `group-bye`). And while
        // no hub of mine has its edge up, the admin's edge too: a member removed while away is told by nobody else (its
        // hubs dropped it), and the admin keeps an edge for it (`StoredGroup.farewells`). Else the admin's side never opens it.
        const admin = session.admin, mine = this.host.edges(groupId);
        const hubUp = live.myHubs.some(key => { const id = mine.get(key); return !!id && this.host.linkReady(id); });
        if (admin && (legacy.includes(admin) || !hubUp)) out.add(admin);
        for (const key of this.standIns(groupId, session, live, hubs, legacy)) out.add(key);
      }
      if (session.isAdmin) for (const key of legacy) out.add(key);
    }
    out.delete(me);
    for (const key of [...out]) if (!rosterHas(session.roster, key)) out.delete(key);
    const edges = this.host.edges(groupId);
    for (const [key, until] of live.gone) if (until <= now) live.gone.delete(key); else if (edges.has(key)) out.add(key);
    // Make before break, as a member on my hubs: an edge that is up stays until a hub whose edge to me is up says it
    // reaches that member, itself (its `k`) or through the hubs it hears (its `v`). Closed at once, texts sent while the
    // hubs' edges opened came 13-35 s late.
    if (!live.hub && live.myHubs.length) {
      const reached = new Set<string>();
      for (const hub of this.hubs(groupId, session, now)) {
        const id = edges.get(hub), keys = live.reach.get(hub);
        if (!keys || !id || !this.host.linkReady(id)) continue;
        for (const key of keys) reached.add(key);
        for (const key of live.reachVia.get(hub) ?? []) reached.add(key);
      }
      for (const [key, id] of edges) if (!out.has(key) && !reached.has(key) && rosterHas(session.roster, key) && this.host.linkReady(id)) out.add(key);
    }
    // Every edge kept, those lingering and those waiting for a hub too: what paces them (`edgeLoad`).
    live.wantedSize = out.size;
    return out;
  }

  /**
   * The members I keep an edge for as one of their stand-ins (WISP 902 · Group Mesh § Hubs, Stand-ins): those the hubs of
   * my beacon reading, on edges that are up, say nobody reaches (`u`), when `standInDuty` gives them to me: at most
   * `STAND_IN_MAX`, among the first `STAND_INS` by rendezvous rank for their key of the members that are reached and no
   * hubs (nor apps without hubs). A member back behind the chain whose hubs all left or closed while it was away reads a
   * beacon no hub writes any more and dials every member it knows; those keep their hubs' edges only, and the hub it has
   * not heard of yet opens an edge it does not open, not knowing it. An edge needs both sides: nobody ever opened the
   * other (agents#2491). Its stand-ins do; it catches up over them (the commits, the secrets) and finds its hubs. Only
   * hubs can say who nobody reaches: a hub's reach is the members that picked it, and hubs hear each other's.
   */
  private standIns(groupId: string, session: GroupSession, live: HubLive, hubs: string[], legacy: string[]): string[] {
    const edges = this.host.edges(groupId), me = session.myKey, none = new Set<string>();
    for (const hub of hubs) {
      const id = edges.get(hub), said = live.reachNone.get(hub);
      if (said && id && this.host.linkReady(id)) for (const key of said) none.add(key);
    }
    if (!none.size || none.has(me)) return [];
    const lost = [...none].filter(key => rosterHas(session.roster, key) && !legacy.includes(key)).sort();
    const standing = session.roster.map(([key]) => key).filter(key => !none.has(key) && !hubs.includes(key) && !legacy.includes(key) && !live.departed.has(key));
    // A hash per pair: worked out again only when who is lost or who stands changes.
    const at = `${lost.join(",")}|${standing.join(",")}`;
    if (live.standFor.at !== at) live.standFor = { at, mine: lost.length ? standInDuty(lost, standing).get(me) ?? [] : [] };
    return live.standFor.mine;
  }

  /**
   * As a hub: the members that neither I (on an edge that is up) nor any hub I hear from (its `group-reach`, on its edge
   * with me) has reached for `standInAfterMs`, but apps without hubs (the admin keeps their edges): what I say in `u`.
   */
  private nobodyReaches(groupId: string, session: GroupSession, live: HubLive, up: string[], now: number): string[] {
    const edges = this.host.edges(groupId), hubs = this.hubs(groupId, session, now);
    const reached = new Set([...up, ...hubs, session.myKey]);
    for (const hub of hubs) {
      const id = edges.get(hub), keys = live.reach.get(hub);
      if (keys && id && this.host.linkReady(id)) for (const key of keys) reached.add(key);
    }
    const legacy = new Set(this.legacyOf(groupId)), out: string[] = [];
    for (const [key] of session.roster) {
      if (reached.has(key) || legacy.has(key) || live.departed.has(key)) { live.unreached.delete(key); continue; }
      const since = live.unreached.get(key) ?? now;
      live.unreached.set(key, since);
      if (now - since >= this.timings.standInAfterMs) out.push(key);
    }
    for (const key of live.unreached.keys()) if (!rosterHas(session.roster, key)) live.unreached.delete(key);
    // At most `UNREACHED_SAID`, the latest lost first: one away for weeks is not why a member back now waits.
    const since = (key: string) => live.unreached.get(key)!;
    return out.sort((a, b) => since(b) - since(a) || (a < b ? -1 : 1)).slice(0, UNREACHED_SAID).sort();
  }

  /**
   * The members whose apps take no hubs: those whose own edge here said so (`edgeReady`, kept in `group`), and those a
   * hub of the beacon I still count on says so of its own edges, unless their own edge here said otherwise.
   */
  private legacy(groupId: string, session: GroupSession, group: StoredGroup, live: HubLive, now: number): string[] {
    const out = new Set(group.legacy ?? []);
    if (live.reachLegacy.size) {
      const hubs = new Set(this.hubs(groupId, session, now));
      for (const [hub, keys] of live.reachLegacy) if (hubs.has(hub)) for (const key of keys) if (!live.takesHubs.has(key)) out.add(key);
    }
    return [...out].filter(key => rosterHas(session.roster, key));
  }

  /** Edges this member keeps in a group: what paces them (`meshEdgeIntervals`), not the roster. */
  edgeLoad(groupId: string, session: GroupSession): number {
    const live = this.live.get(groupId);
    return live && this.large(session) && live.wantedSize ? live.wantedSize + 1 : session.roster.length;
  }

  /**
   * Once a tick per large group: reads the beacon, elects me or steps me down, and as a hub reads my lobby, as a member
   * picks my hubs and asks them. True when what `wanted` says may have changed.
   */
  async tick(groupId: string, session: GroupSession, group: StoredGroup, now: number): Promise<boolean> {
    const live = this.get(groupId, now);
    for (const member of [...live.reactionsWaiting.keys()]) {
      if (live.hub && session.status === "active" && rosterHas(session.roster, member)) this.passWaiting(groupId, session, live, member);
      else live.reactionsWaiting.delete(member);
    }
    if (session.status !== "active" || !this.large(session)) {
      const was = live.hub || live.myHubs.length > 0;
      if (live.hub) { live.hub = false; await this.publish(groupId, session, live, now, false).catch(() => {}); }
      live.myHubs = []; live.members.clear();
      return was;
    }
    const rv = session.rendezvous;
    if (!rv) return false;
    live.me = session.myKey;
    this.prime(live, group, now);
    const before = this.shape(live);
    if (live.epoch !== session.epoch) {
      // A commit moved the beacon: read the new one now, and as a hub say so there at once.
      live.epoch = session.epoch; live.lastRead = 0; live.lastWrite = 0; live.lastTry = 0; live.beacon = []; live.epochRead = false;
      live.publishAfter = 0; live.stepUpAt = 0; live.readAt = 0;
      live.clocks.restart();
    }
    const policy = session.hubPolicy, me = session.myKey, inRoster = (key: string) => rosterHas(session.roster, key);
    const may = mayBeHub(me, policy, inRoster, this.staysOnline);
    const readEvery = live.hub || may ? this.timings.beaconEveryMs : this.timings.beaconReadMs;
    // Repeat stamps dated after now were taken before the device clock went back: long ago, or the hub stops reading
    // and writing the beacon, reading its lobby and saying whom it reaches for the whole step.
    if (!live.lastRead || sinceRepeat(live.lastRead, now) >= readEvery) await this.read(groupId, session, live, now);
    const others = this.listed(live, session, now);
    // A hub keeps an edge with every member: on an app with a budget of connections (a Mac's WKWebView opens about 46
    // in all), only while that fits beside its other groups. Pinned or not: past the budget, a call would not connect.
    const fits = this.fits(groupId, session);
    if (live.hub) live.need = session.others.length;
    // Only on a reading of this epoch's beacon: one the relays' budget held back says nothing of how many hubs there are.
    // Fewer hubs than a member keeps edges with: no wait, the group needs them now. Past that, a delay of my own and a
    // reading made after it that still lists too few, so members that read the same short beacon do not all step up
    // together, and a hub that stepped up meanwhile is seen.
    const counted = this.counted(live, session, now), short = live.epochRead && counted < MESH_HUBS.maxHubs - STEP_UP_MARGIN;
    const needed = counted < MESH_HUBS.hubsPerMember;
    if (!short || live.hub) live.stepUpAt = 0;
    else if (!live.stepUpAt) live.stepUpAt = needed ? now : now + stepUpDelay(me, session.epoch);
    if (!live.hub && may && fits && (policy.pin.includes(me) || (short && now >= live.stepUpAt && (needed || live.readAt >= live.stepUpAt)))) {
      // Whom nobody reaches is counted afresh: what I saw before I stepped down is no hub's word now.
      live.hub = true; live.hubSince = now; live.myHubs = []; live.need = session.others.length; live.unreached.clear();
      await this.publish(groupId, session, live, now, true).catch(() => {});
    } else if (live.hub && (!may || !fits || this.full(live, session, now))) {
      live.hub = false; live.members.clear(); live.unreached.clear();
      // One hub too many is not in the beacon: nothing to take out of it.
      if (!may || !fits) await this.publish(groupId, session, live, now, false).catch(() => {});
    } else if (live.hub && sinceRepeat(live.lastTry, now) >= 5_000 && (now >= live.publishAfter || live.publishHeldAt > now) && (sinceRepeat(live.lastWrite, now) >= this.timings.beaconEveryMs || !live.beacon.some(h => h.key === me))) {
      await this.publish(groupId, session, live, now, true).catch(() => {});
    }
    if (live.hub) {
      await this.serve(groupId, session, live, now, rv);
      // Where a hub's edges go after a restart, before it reads the beacon: the other hubs.
      const hubs = others.map(h => h.key).sort();
      if (hubs.length && (group.hubs ?? []).join() !== hubs.join()) { group.hubs = hubs; this.groups.save(group); }
    } else await this.pick(groupId, session, group, live, now, rv);
    return before !== this.shape(live);
  }

  /**
   * The beacon holds eight hubs, the newest: a hub that a reading of it no longer shows, beside eight others, is one too
   * many, and writing itself in again would only push another out (each would, in turn, and none ever step down). A
   * pinned hub lists itself whatever the beacon holds.
   */
  private full(live: HubLive, session: GroupSession, now: number): boolean {
    return live.epochRead && !session.hubPolicy.pin.includes(session.myKey) && !live.beacon.some(h => h.key === session.myKey)
      && this.counted(live, session, now) >= MESH_HUBS.maxHubs;
  }

  /**
   * The other hubs there are, as far as stepping up or down goes: the beacon's fresh ones and those a reading showed
   * fresh within `graceMs`. A hub whose republish the relays' budget held back past the entry's 90 s is still a hub:
   * counted on fresh entries alone, every such entry brought a member up, and none ever saw enough to step down
   * (agents#1691: 14-20 hubs of 20 members, beacon writes refused 290 times of 339).
   */
  private counted(live: HubLive, session: GroupSession, now: number): number {
    const keys = new Set(this.listed(live, session, now).map(h => h.key));
    // A hub no reading showed (its writes held back too) but that says whom it reaches is one as well: uncounted, every
    // member it serves stepped up beside it, and it never saw enough to step down.
    for (const map of [live.seenHubs, live.claimed]) for (const [key, at] of map) {
      if (now - at <= this.timings.graceMs && key !== session.myKey && rosterHas(session.roster, key) && !live.departed.has(key)) keys.add(key);
    }
    return keys.size;
  }

  private shape(live: HubLive): string { return `${live.hub}|${live.myHubs.join(",")}|${[...live.members.keys()].sort().join(",")}|${live.beacon.map(h => h.key).sort().join(",")}`; }

  private async read(groupId: string, session: GroupSession, live: HubLive, now: number): Promise<void> {
    live.lastRead = now;
    const keys = beaconKeys(session.rendezvous!, groupId);
    // Nothing there (no hub has written it yet) is a reading; a request that failed (the relays' budget) is not.
    let records: GhostRecord[] | null;
    try { records = await this.host.resolve(keys.identity.pubKeyZ32, true); } catch { return; }
    // Held back by the relays' budget, the read answers the packet already known, which may be minutes old: no
    // reading. On it, members stepped up (it listed few hubs) and hubs wrote over the beacon (agents#1691).
    if (this.held(keys.identity.pubKeyZ32)) return;
    live.beacon = live.clocks.inMyTime(readBeacon(keys, records ?? []), now);
    live.firstRead = true; live.epochRead = true; live.readAt = now;
    this.noteHubs(live, session, now);
  }

  /** How long the relays' budget holds the read of this key back: the read that just ended answered no relay's packet. */
  private held(pubKeyZ32: string): number | undefined {
    const wait = this.host.readHeldBackFor?.(pubKeyZ32);
    return wait !== undefined && wait > 0 ? wait : undefined;
  }

  private noteHubs(live: HubLive, session: GroupSession, now: number): void {
    for (const h of this.listed(live, session, now)) live.seenHubs.set(h.key, now);
    // Hubs only by their own word: the beacon has them now, or whom they said they reach is not taken.
    for (const [key, at] of live.claimed) {
      if (live.beacon.some(h => h.key === key)) live.claimed.delete(key);
      else { live.reach.delete(key); if (now - at > this.timings.graceMs || !rosterHas(session.roster, key)) live.claimed.delete(key); }
    }
    for (const [key, at] of live.seenHubs) if (now - at > this.timings.graceMs || !rosterHas(session.roster, key)) live.seenHubs.delete(key);
    // Out of the roster now: someone who leaves and is let in again later may be a hub again.
    for (const key of live.departed) if (!rosterHas(session.roster, key)) live.departed.delete(key);
  }

  /** My entry in the beacon (or none, stepping down), merged with the other fresh hubs I do not drop. */
  private async publish(groupId: string, session: GroupSession, live: HubLive, now: number, listed: boolean): Promise<void> {
    const rv = session.rendezvous;
    if (!rv) return;
    live.lastTry = now;
    const keys = beaconKeys(rv, groupId);
    let existing = live.beacon;
    if (live.lastRead !== now) {
      let records: GhostRecord[] | null;
      try { records = await this.host.resolve(keys.identity.pubKeyZ32, true); } catch (error) { this.holdPublish(live, now, error); return; }
      // A beacon merged from a held reading would write over the hubs written since: no write until a real one.
      const wait = this.held(keys.identity.pubKeyZ32);
      if (wait !== undefined) { live.publishAfter = now + wait; live.publishHeldAt = now; return; }
      existing = live.clocks.inMyTime(readBeacon(keys, records ?? []), now);
      live.readAt = now;
      if (listed) {
        // Pushed out since my last reading: not in again (the next tick steps me down).
        live.beacon = existing; live.lastRead = now; live.firstRead = true; live.epochRead = true;
        this.noteHubs(live, session, now);
        if (this.full(live, session, now)) return;
      }
    }
    const policy = session.hubPolicy;
    const hubs = mergeBeacon(existing, session.myKey, listed ? { key: session.myKey, ts: now, load: live.members.size, since: live.hubSince || now } : null, now,
      key => rosterHas(session.roster, key) && !policy.no.includes(key));
    // Each entry as its hub dated it: no hub's entry is dated by another's clock.
    try { await this.host.publish(keys.identity, beaconRecords(keys, live.clocks.asWritten(hubs)), true); } catch (error) { this.holdPublish(live, now, error); throw error; }
    live.beacon = hubs; live.lastWrite = now; live.lastRead = now; live.readAt = now; live.firstRead = true; live.epochRead = true;
    this.noteHubs(live, session, now);
  }

  /**
   * A write of my entry (or the read before it) the relays' budget held back: not tried again every 5 s (each try a
   * read, held 290 times of 339 on 20 apps: agents#1691), but once the budget says it frees a request.
   */
  private holdPublish(live: HubLive, now: number, error: unknown): void {
    if (isDiscoveryBudgetError(error)) { live.publishAfter = now + Math.min(Math.max(error.retryInMs, 5_000), PUBLISH_WAIT_MAX_MS); live.publishHeldAt = now; }
  }

  /** As a hub: who asked in my lobby, and which of my members are still around. */
  private async serve(groupId: string, session: GroupSession, live: HubLive, now: number, rv: string): Promise<void> {
    const edges = this.host.edges(groupId);
    // An edge up is a member of mine, whoever opened it: the full mesh I was part of before hubs, a member back.
    const hubs = new Set(this.hubs(groupId, session, now));
    for (const [key, id] of edges) if (!hubs.has(key) && rosterHas(session.roster, key) && this.host.linkReady(id)) live.members.set(key, now);
    for (const [key, since] of live.members) {
      const id = edges.get(key);
      if (!rosterHas(session.roster, key)) live.members.delete(key);
      else if (id && this.host.linkReady(id)) live.members.set(key, now);
      else if (now - since > this.timings.memberGoneMs) live.members.delete(key);
    }
    const every = now < live.lobbyBusyUntil ? this.timings.lobbyPollMs : this.timings.lobbyIdlePollMs;
    if (sinceRepeat(live.lastLobbyPoll, now) >= every) {
      live.lastLobbyPoll = now;
      const keys = lobbyKeys(rv, groupId, session.myKey);
      const entries = readLobby(keys, (await this.host.resolve(keys.identity.pubKeyZ32, true).catch(() => null)) ?? []);
      for (const { key, ts } of entries) {
        // Only members: someone removed, or a key the roster never had, is nobody's member here.
        if (now - ts > COMMUNITY_TOPOLOGY.lobbyFreshMs || key === session.myKey || !rosterHas(session.roster, key)) continue;
        if (!live.members.has(key)) {
          live.lobbyBusyUntil = now + this.timings.lobbyBusyMs;
          live.expect.add(key);
          const id = edges.get(key);
          if (id && !this.host.linkReady(id)) this.host.expectPeer?.(id);
        }
        live.members.set(key, Math.max(live.members.get(key) ?? 0, now));
      }
    }
    this.sayReach(groupId, session, live, now);
  }

  /** As a member: keep the hubs that took me, replace those that did not or went, and ask the ones not up yet. */
  private async pick(groupId: string, session: GroupSession, group: StoredGroup, live: HubLive, now: number, rv: string): Promise<void> {
    const edges = this.host.edges(groupId), me = session.myKey;
    const hubs = new Set(this.hubs(groupId, session, now));
    for (const [key, until] of live.avoided) if (until <= now) live.avoided.delete(key);
    for (const key of live.myHubs) {
      const id = edges.get(key);
      if (id && this.host.linkReady(id)) { live.hubWaits.delete(key); live.hubsUp.add(key); continue; }
      // Up, then down: its app closed. Another at once.
      if (live.hubsUp.delete(key)) { live.avoided.set(key, now + 2 * this.timings.hubWaitMs); live.hubWaits.delete(key); continue; }
      const since = live.hubWaits.get(key) ?? now;
      live.hubWaits.set(key, since);
      if (now - since > this.timings.hubWaitMs) { live.avoided.set(key, now + 2 * this.timings.hubWaitMs); live.hubWaits.delete(key); }
    }
    const fresh = this.listed(live, session, now);
    // Hubs only seen a moment ago are candidates too (a reading missed them), after the fresh ones.
    const candidates: Hub[] = [...fresh, ...[...hubs].filter(key => !fresh.some(h => h.key === key)).map(key => ({ key, ts: 0, load: 0 }))];
    const kept = live.myHubs.filter(key => hubs.has(key) && !live.avoided.has(key));
    for (const key of pickMeshHubs(me, candidates, now, new Set(live.avoided.keys()))) if (kept.length < MESH_HUBS.hubsPerMember && !kept.includes(key)) kept.push(key);
    // Every hub avoided: the least bad ones rather than none, while there are hubs.
    if (!kept.length) kept.push(...pickMeshHubs(me, candidates, now));
    if (kept.join() !== live.myHubs.join()) {
      live.myHubs = kept;
      for (const [key] of live.hubsUp) if (!kept.includes(key)) live.hubsUp.delete(key);
      if (kept.length && (group.hubs ?? []).join() !== kept.join()) { group.hubs = kept; this.groups.save(group); }
    }
    for (const hub of kept) {
      const id = edges.get(hub);
      if (id && this.host.linkReady(id)) continue;
      if (sinceRepeat(live.lobbyWrites.get(hub) ?? 0, now) < this.timings.lobbyWriteMs) continue;
      live.lobbyWrites.set(hub, now);
      if (!id) live.expect.add(hub); else this.host.expectPeer?.(id);
      const keys = lobbyKeys(rv, groupId, hub);
      try {
        const existing = readLobby(keys, (await this.host.resolve(keys.identity.pubKeyZ32, true)) ?? []);
        // Dated by the hub's clock, where mine differs: the hub reads its lobby by its own, and so do the members that write there.
        const theirs = now - live.clocks.ahead(hub);
        await this.host.publish(keys.identity, lobbyRecords(keys, mergeLobby(existing, { key: me, ts: theirs }, theirs)), true);
      } catch { live.lobbyWrites.delete(hub); }
    }
  }

  /** As a hub: whom I reach, to my edges, when it changed (at most every `reachEveryMs`), or to one edge that just opened. */
  private sayReach(groupId: string, session: GroupSession, live: HubLive, now: number, only?: string): void {
    const edges = this.host.edges(groupId);
    const up = [...edges].filter(([key, id]) => rosterHas(session.roster, key) && this.host.linkReady(id)).map(([key]) => key).sort();
    const none = this.nobodyReaches(groupId, session, live, up, now);
    const via = this.viaMyHubs(groupId, session, live, up, now);
    const said = `${up.join(",")}|${via.join(",")}|${none.join(",")}`;
    // Said when it changed (at most every `reachEveryMs`), and once a minute anyway: it is also how members that could
    // not read the beacon know I am a hub.
    const since = sinceRepeat(live.lastReach, now);
    if (!only && ((said === live.sentReach && since < REACH_AGAIN_MS) || since < this.timings.reachEveryMs)) return;
    if (!only) { live.sentReach = said; live.lastReach = now; }
    // Only of my own edges: that is all a hub can know of members' apps (and all a member takes from it).
    const legacy = this.legacyOf(groupId).filter(key => up.includes(key));
    const frame: GroupReachFrame = { t: "group-reach", g: groupId, k: up, ...(via.length ? { v: via } : {}), ...(legacy.length ? { l: legacy } : {}), ...(none.length ? { u: none } : {}) };
    for (const [key, id] of edges) {
      if ((only && key !== only) || !rosterHas(session.roster, key) || !this.host.linkReady(id)) continue;
      try { this.host.sendOnLink(id, frame); } catch { /* closing */ }
    }
  }
  private legacyOf(groupId: string): string[] { return this.groups.stored(groupId)?.legacy ?? []; }

  /**
   * As a hub: the members the hubs I hear from reach on their own edges (their `k`, on an edge with me that is up), but
   * those on mine and me: what I say in `v`. A member on another hub's edges is reached through me, a hub further.
   */
  private viaMyHubs(groupId: string, session: GroupSession, live: HubLive, up: string[], now: number): string[] {
    const edges = this.host.edges(groupId), mine = new Set([...up, session.myKey]), out = new Set<string>();
    for (const hub of this.hubs(groupId, session, now)) {
      const id = edges.get(hub), keys = live.reach.get(hub);
      if (keys && id && this.host.linkReady(id)) for (const key of keys) if (!mine.has(key) && rosterHas(session.roster, key)) out.add(key);
    }
    return [...out].sort();
  }

  /**
   * An edge came up: as a hub, the member counts as mine and hears whom I reach. `hubs`: its app takes part in hubs
   * (`paired-groups` 4); one that does not is recorded, so hubs keep edges with it. True when `group` changed.
   */
  edgeReady(groupId: string, session: GroupSession, group: StoredGroup, key: string, hubs: boolean, now: number): boolean {
    let changed = false;
    const legacy = new Set(group.legacy ?? []);
    if (!hubs && !legacy.has(key)) { legacy.add(key); changed = true; }
    if (hubs && legacy.delete(key)) changed = true;
    if (changed) group.legacy = [...legacy].sort();
    const live = this.live.get(groupId);
    if (live) {
      // Its own word on its app beats any hub's.
      if (hubs) live.takesHubs.add(key); else live.takesHubs.delete(key);
    }
    if (live?.hub && this.large(session)) {
      if (!this.hubs(groupId, session, now).includes(key)) live.members.set(key, now);
      this.sayReach(groupId, session, live, now, key);
      // Reactions are in no log: what I passed on lately, again, to a member back (it keeps the newest of each).
      const id = this.host.edges(groupId).get(key);
      if (id) for (const frame of live.reactions.values()) if (frame.k !== key && rosterHas(session.roster, frame.k)) { try { this.host.sendOnLink(id, frame); } catch { break; } }
    }
    return changed;
  }

  /**
   * Whether `passReaction` would do anything with a member's reaction: as a hub, or holding a copy kept from when I was
   * one, a number newer than the copy I hold. Asked before its signature is checked: in a group without hubs, or for a
   * reaction I hold already, the check would be thrown away.
   */
  wantsReaction(groupId: string, member: string, reaction: WireReaction): boolean {
    const live = this.live.get(groupId);
    if (!live) return false;
    const held = live.reactions.get(`${member} ${reaction.id}`);
    return held ? held.n < reaction.n : live.hub;
  }

  /**
   * Whether a hub's copy of a member's reaction is newer than any I took of that member and message. One that is not
   * changes nothing (each hub I keep an edge with passes the same reaction on), and is dropped before its signature
   * costs a check; one that is, is checked before anything counts it.
   */
  newerReaction(groupId: string, member: string, reaction: WireReaction): boolean {
    const n = this.live.get(groupId)?.taken.get(`${member} ${reaction.id}`);
    return n === undefined || reaction.n > n;
  }

  /** A member's reaction I took: over its own edge (pinned to its key), or a hub's copy whose signature held. */
  tookReaction(groupId: string, member: string, reaction: WireReaction): void {
    const live = this.live.get(groupId);
    if (!live) return;
    const at = `${member} ${reaction.id}`, n = live.taken.get(at);
    if (n !== undefined && n >= reaction.n) return;
    live.taken.delete(at);
    live.taken.set(at, reaction.n);
    while (live.taken.size > REACTIONS_TAKEN) live.taken.delete(live.taken.keys().next().value!);
  }

  /**
   * As a hub, a member's signed reaction goes on to my other edges, the first time I see that number from that member
   * for that message; and it is kept (the latest `REACTIONS_KEPT`) for members whose edge opens later. Stepped down,
   * one I kept still follows what I take: a hub again, I would say a reaction taken back meanwhile to a member back.
   */
  passReaction(groupId: string, session: GroupSession, from: string, frame: GroupReactedFrame): void {
    const live = this.live.get(groupId);
    if (!live) return;
    const at = `${frame.k} ${frame.id}`, held = live.reactions.get(at);
    if (held && held.n >= frame.n) return;
    if (!live.hub) { if (held) live.reactions.set(at, frame); return; }
    // Paced per member before it goes on, as each member would take them. Past the window, the highest numbers wait for
    // room and go first: a member's numbers only go up, so old copies said again (any member holds them) never keep a
    // newer one of that member from going on. Dropped, the window went to whoever filled it first.
    let waiting = live.reactionsWaiting.get(frame.k);
    if (!waiting) live.reactionsWaiting.set(frame.k, waiting = new Map());
    const known = waiting.get(at);
    if (!known || known.frame.n < frame.n) waiting.set(at, { from, frame });
    while (waiting.size > REACTION_LIMITS.receive) {
      let lowest = at;
      for (const [key, entry] of waiting) if (entry.frame.n < waiting.get(lowest)!.frame.n) lowest = key;
      waiting.delete(lowest);
    }
    this.passWaiting(groupId, session, live, frame.k);
  }

  /** As a hub, a member's reactions that wait (`reactionsWaiting`) go on, highest number first, as its window has room. */
  private passWaiting(groupId: string, session: GroupSession, live: HubLive, member: string): void {
    const waiting = live.reactionsWaiting.get(member);
    if (!waiting) return;
    let pace = live.reactionPace.get(member);
    if (!pace) live.reactionPace.set(member, pace = new ReactionWindow(REACTION_LIMITS.receive, REACTION_LIMITS.windowMs));
    for (const [at, { from, frame }] of [...waiting].sort((a, b) => b[1].frame.n - a[1].frame.n)) {
      const held = live.reactions.get(at);
      if (held && held.n >= frame.n) { waiting.delete(at); continue; }
      if (!pace.take()) break;
      waiting.delete(at);
      this.sendReaction(groupId, session, live, from, at, frame);
    }
    if (!waiting.size) live.reactionsWaiting.delete(member);
  }

  private sendReaction(groupId: string, session: GroupSession, live: HubLive, from: string, at: string, frame: GroupReactedFrame): void {
    live.reactions.delete(at);
    live.reactions.set(at, frame);
    while (live.reactions.size > REACTIONS_KEPT) live.reactions.delete(live.reactions.keys().next().value!);
    for (const [key, id] of this.host.edges(groupId)) {
      if (key === from || key === frame.k || !rosterHas(session.roster, key) || !this.host.linkReady(id)) continue;
      try { this.host.sendOnLink(id, frame); } catch { /* closing */ }
    }
  }

  /**
   * What a hub says it reaches, and which members on its edges have apps that take no hubs. Taken from a hub of the
   * beacon as I read it (or seen there within `graceMs`); from another member, only that it says it is a hub (`claimed`),
   * and nothing it says of other members' apps. At most one
   * every `REACH_HEARD_MS` from a member. Nothing of it is saved: what a member's app takes, its own edge says (`edgeReady`).
   * Whether it was taken: one left aside changes nothing the group shows.
   */
  reached(groupId: string, session: GroupSession, from: string, frame: Record<string, unknown>, now: number): boolean {
    if (!rosterHas(session.roster, from) || from === session.myKey || !Array.isArray(frame.k) || frame.k.length > session.roster.length) return false;
    const live = this.get(groupId, now);
    if (sinceRepeat(live.reachHeard.get(from) ?? -Infinity, now) < REACH_HEARD_MS) return false;
    if (session.hubPolicy.no.includes(from) || live.departed.has(from)) return false;
    const seen = live.seenHubs.get(from);
    const inBeacon = live.beacon.some(h => h.key === from) || (seen !== undefined && now - seen <= this.timings.graceMs);
    live.reachHeard.set(from, now);
    for (const [key] of live.reachHeard) if (!rosterHas(session.roster, key)) live.reachHeard.delete(key);
    const reach = new Set(frame.k.filter((key): key is string => typeof key === "string" && rosterHas(session.roster, key)));
    if (!inBeacon) {
      // Only hubs say whom they reach, but none of my readings showed this one: counted as one when I step up or down,
      // a hub to me only until my first reading of this epoch's beacon, and nothing it says of members' apps is taken.
      live.claimed.set(from, now);
      if (!live.epochRead) live.reach.set(from, reach);
      return true;
    }
    live.reach.set(from, reach);
    live.seenHubs.set(from, now);
    // Whom the hubs it hears from reach, by this hub's word: shown reachable through it, nothing else. A longer list
    // than the roster is not taken.
    const via = Array.isArray(frame.v) && frame.v.length <= session.roster.length
      ? frame.v.filter((key): key is string => typeof key === "string" && key !== session.myKey && !reach.has(key) && rosterHas(session.roster, key)) : [];
    if (via.length) live.reachVia.set(from, new Set(via)); else live.reachVia.delete(from);
    // Whom nobody reaches, by this hub's word (a hub of the beacon only, as above): members of the roster it does not reach
    // itself, not me (my edge with it is up). A longer list than a hub says is not taken.
    const none = Array.isArray(frame.u) && frame.u.length <= Math.min(UNREACHED_SAID, session.roster.length)
      ? frame.u.filter((key): key is string => typeof key === "string" && key !== session.myKey && !reach.has(key) && rosterHas(session.roster, key)) : [];
    if (none.length) live.reachNone.set(from, new Set(none)); else live.reachNone.delete(from);
    if (!Array.isArray(frame.l) || frame.l.length > session.roster.length) { live.reachLegacy.delete(from); return true; }
    // A hub knows only of the members whose edges it holds.
    const legacy = frame.l.filter((key): key is string => typeof key === "string" && key !== session.myKey && reach.has(key) && !live.takesHubs.has(key));
    if (legacy.length) live.reachLegacy.set(from, new Set(legacy)); else live.reachLegacy.delete(from);
    return true;
  }

  /**
   * A member I have no edge with is reachable through a hub whose edge to me is up and that says it reaches them: on its
   * own edges (`k`), or through a hub it hears from (`v`).
   */
  viaHub(groupId: string, session: GroupSession, key: string, now: number): boolean {
    const live = this.live.get(groupId);
    if (!live) return false;
    const edges = this.host.edges(groupId), hubs = new Set(this.hubs(groupId, session, now));
    for (const [hub, keys] of live.reach) {
      if (!hubs.has(hub)) continue;
      const id = edges.get(hub);
      if ((keys.has(key) || !!live.reachVia.get(hub)?.has(key)) && id && this.host.linkReady(id)) return true;
    }
    return false;
  }

  /**
   * As a hub, what the session took for the first time goes on to every other edge that is up: not back where it came
   * from, nor to its author. Everyone else takes it as a frame handed on (WISP 902 § Catch-up); a member, a commit with
   * the epoch's secret sealed for it when I hold it (`GroupSession.handOnTo`), so it can write at once.
   */
  passOn(groupId: string, session: GroupSession, from: string, frames: GroupEdgeFrame[]): number {
    const live = this.live.get(groupId);
    if (!live?.hub || !frames.length) return 0;
    let sent = 0;
    for (const [key, id] of this.host.edges(groupId)) {
      if (key === from || !this.host.linkReady(id)) continue;
      // Someone just taken out hears the commit that says so, and nothing else.
      const member = rosterHas(session.roster, key);
      const until = member ? Infinity : removalEpoch(session.state.chain, key);
      for (const frame of frames) {
        if (authorOf(frame) === key || (!member && (frame.t !== "group-commit" || frame.commit.e > until))) continue;
        try { this.host.sendOnLink(id, member ? session.handOnTo(key, frame) : frame); sent++; } catch { break; }
      }
    }
    return sent;
  }
}

/**
 * The epoch of the commit that took `key` out of the group for the last time: the one after the last roster it was
 * in. -1 for a key the chain never had. Someone out of the roster is sent no commit past it.
 */
export function removalEpoch(chain: readonly GroupCommit[], key: string): number {
  for (let e = chain.length - 1; e >= 0; e--) if (rosterHas(chain[e].m, key)) return e + 1;
  return -1;
}

function authorOf(frame: GroupEdgeFrame): string | undefined {
  switch (frame.t) {
    case "group-msg": case "group-edit": return frame.s;
    case "group-bye": case "group-name": return frame.k;
    case "group-commit": return frame.commit.by;
    case "group-meta": return frame.by;
    default: return undefined;
  }
}

/** A member's own delay before it steps up (`STEP_UP_DELAY_MS`): from its key and the epoch, so members spread out. */
function stepUpDelay(key: string, epoch: number): number {
  let hash = epoch | 0;
  for (let i = 0; i < key.length; i++) hash = (Math.imul(hash, 31) + key.charCodeAt(i)) | 0;
  return ((hash >>> 0) % STEP_UP_DELAY_MS);
}

