import { DiscoveryBudgetError, identityFromSeedB64, type GhostRecord, type GroupMessageFrame } from "@ghostly/core";
import { Groups, meshEdgeScale, type GroupStore, type GroupsHost } from "../src/engine/groups";
import { communityEdgeScale } from "../src/engine/communityEdgePace";
import { COMMUNITY_TIMINGS, type CommunityTimings } from "../src/engine/community";
import type { CommunitySeq, GroupLight, GroupLive, StoredGroup, StoredLeftCommunity, StoredMessage } from "../src/shared/types";

/**
 * Headless peers running the real group engine (`Groups` → `Communities` → `CommunitySession`),
 * with no UI and no WebRTC: Pkarr is a shared map, and an edge or entry session is up when both
 * ends have opened it and both peers are online. Frames are delivered asynchronously, cloned, and
 * counted. The unit tests and the load test (`npm run test:group-load`) share it.
 */
interface Edge {
  g: string; me: string; peer: string; kind: "edge" | "host" | "guest"; announced: boolean;
  /** With a `NetworkModel`: when this side opened it, polls fast until, last polled, polls that found the other side, up since. */
  openedAt: number; fastUntil: number; lastPoll: number; polls: number; upAt?: number; wasUp?: boolean;
  /** An edge opened expecting the other side at once; its presence published (the first thing a link does). */
  expected?: boolean;
  published?: boolean;
  /** It saw the other side, and its offer or answer went out (a write the budget may hold back a while). */
  sawPeer?: boolean;
  signaled?: boolean;
  /** The admission over this entry session is done (`entryDone`): it closes once the other side has. */
  done?: boolean;
}

/**
 * What the in-memory network costs, when a test wants it to (the load and unit tests keep it free):
 * each app's Pkarr budget, and a link that comes up only after both sides polled each other's
 * record a few times (offer, answer), at the pace a `LinkSession` polls on relays: fast while it
 * expects the peer (after opening an entry session or an expected edge, or on finding a fresh
 * packet of the other side), at the background pace otherwise, rarely once up. What each side
 * publishes is charged as a link does: its presence, its offer or answer, the signal cleared once
 * connected. A poll or a publish the budget refuses does not happen.
 */
export interface NetworkModel {
  /** Pkarr requests per app and minute: a resolve costs 1, a publish 2 (it goes to both relays); background ones only up to `backgroundPerMinute`. */
  budgetPerMinute: number;
  backgroundPerMinute: number;
  /** After a link's write the budget refused, reads (and background writes) wait this long, so the write goes first (`WRITE_FIRST_MS`). */
  writeFirstMs: number;
  /** Polls each side needs, once both sides exist, before the link is up. */
  signalPolls: number;
  fastPollMs: number;
  backgroundPollMs: number;
  connectedPollMs: number;
  /** How long a side polls fast after `expectPeer`. */
  expectMs: number;
}
/** The web app on public relays: 30 requests a minute to each of two (20 for background ones, a refused link write first), `RELAY_POLL_INTERVALS`, `EXPECT_PEER_MS`. */
export const RELAY_NETWORK: NetworkModel = { budgetPerMinute: 60, backgroundPerMinute: 40, writeFirstMs: 5_000, signalPolls: 2, fastPollMs: 2_000, backgroundPollMs: 30_000, connectedPollMs: 60_000, expectMs: 30_000 };
export interface Peer {
  name: string;
  groups: Groups;
  store: GroupStore;
  messages: StoredMessage[];
  links: Map<string, Edge>;
  online: boolean;
  nick: string;
  /** Frames and bytes this peer sent. */
  sent: { frames: number; bytes: number };
  /** Pkarr requests (with a `NetworkModel`): when each was made (the background ones also on their own), and how many the budget refused. */
  spent: number[];
  spentBackground: number[];
  refused: number;
  /** With `heldReads`: the packet this app last read or wrote per key, and until when a read of it is held back. */
  known: Map<string, GhostRecord[]>;
  heldUntil: Map<string, number>;
  /** When a link write of this app was last refused, while it waits for the budget. */
  writeWaiting?: number;
  /** An app from before hubs (`paired-groups` 3): it keeps every private group a full mesh and does not announce version 4. */
  legacy?: boolean;
  /** An app that stays online (Desktop, CLI): a hub of private groups past 16 members. */
  staysOnline?: boolean;
  /**
   * Its Pkarr requests are counted, never refused: the Desktop app and the CLI read the Mainline DHT, not the relays,
   * so the relays' budget does not hold them back.
   */
  unmetered?: boolean;
  /** How far its device's clock is from the world's (ms, positive when ahead): its engine ticks by that clock. */
  clock?: number;
  /** The most connections its groups hold (a Mac's `peerBudget`), and how many groups not in this world hold now. */
  peerBudget?: number;
  heldElsewhere?: number;
  /** What its engine runs on: kept for `restart`, which starts a new engine on it. */
  host: GroupsHost;
}

/** A map that says when what it holds changes (`changed`): the world's peers and their links, which `counterpart` indexes. */
class Watched<K, V> extends Map<K, V> {
  changed?: () => void;
  override set(key: K, value: V): this { this.changed?.(); return super.set(key, value); }
  override delete(key: K): boolean { this.changed?.(); return super.delete(key); }
  override clear(): void { this.changed?.(); super.clear(); }
}

/** Where a link sits in the world's index: its kind, its group and both ends. */
const linkKey = (kind: Edge["kind"], g: string, me: string, peer: string) => `${kind} ${g} ${me} ${peer}`;

/** Numbers in [0, 1) from a seed (xorshift32): the same ones every run. */
export function seededRandom(seed: number): () => number {
  let x = Math.imul(seed, 2654435761) >>> 0 || 1;
  return () => { x ^= x << 13; x >>>= 0; x ^= x >>> 17; x ^= x << 5; x >>>= 0; return x / 2 ** 32; };
}

/**
 * A world that runs the same way every time, from `seed`: the keys, nonces and ids its engines draw
 * (`crypto.getRandomValues`, `crypto.randomUUID`) come from the seed, and the wall clock reads the world's clock, as
 * an app's engine and its device's clock agree. Give the world `seededRandom` too (its engines' own random waits).
 * A run under a relays' budget is chaotic: which edge gets a minute's requests first, a hub entry a second staler than
 * another. With random keys and waits, a test of one went a different way each run, and failed one run in three in
 * ways no run could repeat (bug hunt, 2026-10-17). Call before adding peers; returns what puts the globals back.
 */
export function sameRun(world: CommunityWorld, seed: number, start = Date.UTC(2026, 9, 1)): () => void {
  const next = seededRandom(seed ^ 0x5bd1e995), byte = () => Math.floor(next() * 256);
  const nextCurve = seededRandom(seed ^ 0x2545f491), curveByte = () => Math.floor(nextCurve() * 256);
  const cr = globalThis.crypto, now = Date.now;
  const own = (["getRandomValues", "randomUUID"] as const).map(key => [key, Object.getOwnPropertyDescriptor(cr, key)] as const);
  const random = cr.getRandomValues.bind(cr);
  cr.getRandomValues = (<T extends ArrayBufferView | null>(array: T): T => {
    // The curves' scalar blinding draws as many bytes as a key derivation or a signature does, and its products do not
    // depend on them: from the seed, a public key the process derived before (`identityFromSeed` keeps them) left the
    // next keys and nonces in other bytes, and a test run twice in one process went two ways.
    const limit = Error.stackTraceLimit;
    Error.stackTraceLimit = 6;
    const stack = new Error().stack ?? "";
    Error.stackTraceLimit = limit;
    if (stack.includes("mulCTBlinded")) return random(array);
    // A key the curves draw themselves (`sealSecret`'s one-time X25519 key) went by with the blinding, from the machine:
    // every sealed secret, and so every run, went its own way (one in a hundred not a hub again in time). From a seed of
    // its own, so the keys and nonces the other tests' seeds were picked for stay where they were.
    const draw = stack.includes("@noble/") ? curveByte : byte;
    const bytes = new Uint8Array(array!.buffer, array!.byteOffset, array!.byteLength);
    for (let i = 0; i < bytes.length; i++) bytes[i] = draw();
    return array;
  }) as typeof cr.getRandomValues;
  cr.randomUUID = (() => {
    const hex = Array.from({ length: 16 }, byte).map((b, i) => (i === 6 ? 0x40 | (b & 15) : i === 8 ? 0x80 | (b & 63) : b).toString(16).padStart(2, "0")).join("");
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  }) as typeof cr.randomUUID;
  world.now = start;
  Date.now = () => world.now;
  // The sessions' long loops (sealing a secret for each member, checking a chain) let the thread go after a few ms of
  // work (`pacer`): on the real clock, a slower machine let it go in other places, the frames and turns waiting meanwhile
  // went on in another order, and a run went another way. On the world's clock, a step's work is done within the step.
  const mono = Object.getOwnPropertyDescriptor(performance, "now");
  performance.now =() => world.now - start;
  return () => {
    for (const [key, descriptor] of own) if (descriptor) Object.defineProperty(cr, key, descriptor); else delete (cr as unknown as Record<string, unknown>)[key];
    if (mono) Object.defineProperty(performance, "now", mono); else delete (performance as unknown as Record<string, unknown>).now;
    Date.now = now;
  };
}

/**
 * With the private groups' small rows (`GroupLive`), pin and deletion rows (`GroupLight`) and rows of my frames
 * (`GroupLive.frames`), the communities' counter rows (`CommunitySeq`) and the communities left that are followed
 * (`StoredLeftCommunity`), as the engine's database keeps them.
 */
function memoryStore(messages: StoredMessage[]): GroupStore {
  const groups = new Map<string, StoredGroup>(), live = new Map<string, GroupLive>(), light = new Map<string, GroupLight>(), seqs = new Map<string, CommunitySeq>(), left = new Map<string, StoredLeftCommunity>();
  const frames = new Map<string, Map<string, GroupMessageFrame>>();
  return {
    getGroups: async () => [...groups.values()].map(g => structuredClone(g)),
    putGroup: async (g, row) => {
      groups.set(g.id, structuredClone(g));
      if (row !== undefined) light.delete(g.id);
      if (row) live.set(g.id, structuredClone(row)); else if (row === null) { live.delete(g.id); frames.delete(g.id); }
    },
    deleteGroup: async id => { groups.delete(id); live.delete(id); light.delete(id); seqs.delete(id); frames.delete(id); for (let i = messages.length - 1; i >= 0; i--) if (messages[i].linkId === `group:${id}`) messages.splice(i, 1); },
    getMessages: async linkId => messages.filter(m => m.linkId === linkId).sort((a, b) => a.timestamp - b.timestamp),
    getMessage: async (linkId, id) => messages.find(m => m.linkId === linkId && m.id === id),
    getGroupLive: async () => structuredClone(live),
    putGroupLive: async (id, row) => { live.set(id, structuredClone(row)); },
    getGroupLight: async () => structuredClone(light),
    putGroupLight: async (id, row) => { light.set(id, structuredClone(row)); },
    getGroupFrames: async () => new Map([...frames].map(([id, rows]) => [id, [...rows.values()].map(f => structuredClone(f))])),
    putGroupFrames: async (id, put, drop) => {
      const rows = frames.get(id) ?? new Map<string, GroupMessageFrame>();
      for (const key of drop) rows.delete(key);
      for (const f of put) rows.set(`${f.e}:${f.n}`, structuredClone(f));
      frames.set(id, rows);
    },
    getCommunitySeqs: async () => structuredClone(seqs),
    putCommunitySeq: async (id, row) => { seqs.set(id, structuredClone(row)); },
    getGroupsLeft: async () => [...left.values()].map(row => structuredClone(row)),
    putGroupLeft: async row => { left.set(row.id, structuredClone(row)); },
    deleteGroupLeft: async id => { left.delete(id); },
  };
}

export class CommunityWorld {
  readonly peers = new Watched<string, Peer>();
  /**
   * Every peer's links by kind, group and both ends (`linkKey`), in the order `counterpart` walked them, made again
   * after a link or a peer came or went. It walked every link of every peer for each frame sent and each `linkReady`,
   * a third of the load test's time at 128 members (bug hunt, 2026-11-12).
   */
  private linkIndex: Map<string, { peer: Peer; linkId: string }[]> | null = null;
  readonly pkarr = new Map<string, GhostRecord[]>();
  now = Date.now();
  pkarrOps = 0;
  /** Sees every Pkarr request an app makes (tests counting what a door reads), and whether it is a hub's own (`door`). */
  onPkarr: ((peer: Peer, op: "resolve" | "publish", key: string, background: boolean, door: boolean, bell?: boolean) => void) | null = null;
  /** Cuts the network in parts: links (and Pkarr reads) only work within one part. */
  part: ((peer: Peer) => number) | null = null;
  /** Cuts two peers apart (their link and their reads of each other), whatever `part` says. */
  cut: ((a: Peer, b: Peer) => boolean) | null = null;
  private sameSide(a: Peer, b: Peer): boolean { return (!this.part || this.part(a) === this.part(b)) && !this.cut?.(a, b); }
  /** Keeps the edges between two peers from coming up (their entry session still does): an edge whose signaling is slow. */
  holdEdge: ((a: Peer, b: Peer) => boolean) | null = null;
  /**
   * Two hubs answering one joiner run the same end of its entry session: here nobody gets through. On relays the record
   * written last stands, and the joiner may get through to that hub (CLI daemons, 2026-10-11): a test says which.
   */
  entryWinner: Peer | null = null;
  /** Fails an app's Pkarr reads (a test says whose, and of which key): the relays' budget, or the network. */
  failRead: ((peer: Peer, key: string) => boolean) | null = null;
  /**
   * Refuses every background request of an app (a test says whose): the relays' budget while its links signal and the
   * looks of its other chats take every request a minute frees, ahead of a community's looks.
   */
  holdBackground: ((peer: Peer) => boolean) | null = null;
  /**
   * Reads of these keys answer what the record held at the start of the step: what apps that read and write in the same
   * second see (each read is done before any of their writes lands). Writes land at once, as before.
   */
  readsFromStepStart: ((key: string) => boolean) | null = null;
  /**
   * As the engine's relay client does (relay.ts `resolve`): a read the budget holds back answers the packet this app
   * already knows of the key (its last reading, or its own write), with nothing in the answer to say it is old; only
   * `readHeldBackFor` says the read was held. A write the budget holds back is a `DiscoveryBudgetError`. Without it, a
   * held read fails, which no engine code mistakes for a reading (agents#1691: the World hid the hubs' pile-up).
   */
  heldReads = false;
  /** With `heldReads`: background reads and writes the relays' budget holds back besides the World's own count (a test says which). */
  holdRead: ((peer: Peer, key: string) => boolean) | null = null;
  holdWrite: ((peer: Peer, key: string) => boolean) | null = null;
  private stepStart = new Map<string, GhostRecord[]>();
  /** An edge that was up and dropped looks "seen" from its side alone, as the engine's does while it dials again. */
  redialSeen = false;
  /** Loses frames on the way (a test says which): the network is not perfect. */
  drop: ((from: Peer, to: Peer, frame: Record<string, unknown>) => boolean) | null = null;
  /**
   * How many frames from one peer reach another at a time (a test says whose; 0 for all at once, as without it): the
   * rest wait their turn while the other links go on, as a long answer does on a slow connection.
   */
  slow: ((from: Peer, to: Peer) => number) | null = null;
  /** With `slow`: the frames that wait go once per step of the clock (`run`), not all within one: an answer that takes time. */
  slowByClock = false;
  private readonly slowed = new Map<string, { per: number; frames: (() => void)[] }>();
  private pending: Promise<unknown>[] = [];

  constructor(private readonly timings: CommunityTimings = { ...COMMUNITY_TIMINGS, hubJitterMs: 0 }, readonly network: NetworkModel | null = null, private readonly random: () => number = Math.random) {
    this.peers.changed = () => { this.linkIndex = null; };
  }

  /** One Pkarr request of `cost`, if the app's budget allows it (always, without a `NetworkModel`). */
  /** Sees every request the network model charges (or refuses), with what it was for. */
  onSpend: ((peer: Peer, what: string, cost: number, ok: boolean) => void) | null = null;
  private spend(peer: Peer, cost: number, background = false, write = false, what = "request"): boolean {
    if (!this.network) return true;
    const ok = this.charge(peer, cost, background, write);
    this.onSpend?.(peer, what, cost, ok);
    return ok;
  }
  private charge(peer: Peer, cost: number, background: boolean, write: boolean): boolean {
    if (!this.network) return true;
    peer.spent = peer.spent.filter(at => this.now - at < 60_000);
    peer.spentBackground = peer.spentBackground.filter(at => this.now - at < 60_000);
    const linkWrite = write && !background;
    if (peer.unmetered) { for (let i = 0; i < cost; i++) peer.spent.push(this.now); return true; }
    if ((!linkWrite && this.now - (peer.writeWaiting ?? -Infinity) < this.network.writeFirstMs) || peer.spent.length + cost > this.network.budgetPerMinute || (background && peer.spentBackground.length + cost > this.network.backgroundPerMinute)) { peer.refused++; if (linkWrite) peer.writeWaiting = this.now; return false; }
    if (linkWrite) peer.writeWaiting = undefined;
    for (let i = 0; i < cost; i++) { peer.spent.push(this.now); if (background) peer.spentBackground.push(this.now); }
    return true;
  }
  private opened(g: string, me: string, other: string, kind: Edge["kind"], expect: boolean): Edge {
    return { g, me, peer: other, kind, announced: false, openedAt: this.now, fastUntil: expect ? this.now + (this.network?.expectMs ?? 0) : 0, lastPoll: -Infinity, polls: 0 };
  }

  /**
   * `extra`: more of the host, for what a test runs on top of the groups (payments). `app`: an app that stays online
   * (a hub of large private groups), or one from before hubs.
   */
  add(name: string, extra?: (peer: Peer) => Partial<GroupsHost>, app: { staysOnline?: boolean; legacy?: boolean; unmetered?: boolean; peerBudget?: number; heldElsewhere?: number; clock?: number } = {}): Peer {
    const links = this.watch(new Map<string, Edge>());
    const messages: StoredMessage[] = [];
    const places = new Map<number, string>();
    const peer: Peer = { name, groups: null as unknown as Groups, store: memoryStore(messages), messages, links, online: true, nick: name, sent: { frames: 0, bytes: 0 }, spent: [], spentBackground: [], refused: 0, known: new Map(), heldUntil: new Map(), host: null as unknown as GroupsHost, ...app };
    const host: GroupsHost = {
      sendOnLink: (linkId, frame) => {
        const edge = links.get(linkId), there = edge && this.counterpart(edge);
        if (!edge || !there || !this.up(peer, edge, there)) throw new Error("link down");
        const data = JSON.stringify(frame);
        peer.sent.frames++; peer.sent.bytes += data.length;
        const copy = JSON.parse(data) as Record<string, unknown>;
        // An app from before hubs drops the frames it does not know (its session has no case for them).
        if (there.peer.legacy && (copy.t === "group-bye" || copy.t === "group-reach" || copy.t === "group-reacted")) return;
        if (this.drop?.(peer, there.peer, copy)) return;
        const deliver = () => { this.pending.push(edge.kind === "edge" ? there.peer.groups.handleEdgeFrame(edge.g, edge.me, copy) : there.peer.groups.handleContactFrame(there.linkId, copy)); };
        const per = this.slow?.(peer, there.peer) ?? 0, way = `${peer.name}>${there.peer.name}`;
        if (per <= 0 && !this.slowed.get(way)?.frames.length) { deliver(); return; }
        const queue = this.slowed.get(way) ?? { per: Math.max(per, 1), frames: [] };
        this.slowed.set(way, queue);
        queue.frames.push(deliver);
      },
      // Version 4 (hubs) only between two apps that announce it.
      linkReady: (linkId, version = 1) => { const edge = links.get(linkId), there = edge && this.counterpart(edge); return !!there && this.up(peer, edge, there) && (version < 4 || (!peer.legacy && !there.peer.legacy)); },
      // Its app runs and its packets reach this one: an app that closed, or one cut off, publishes nothing this one reads,
      // and what it published before is fresh only half a minute (`otherEndSeen`).
      linkSeen: linkId => {
        const edge = links.get(linkId), there = edge && this.counterpart(edge);
        // With `redialSeen`, as the engine does: an edge that was up and dropped dials again at once, and a connection
        // under way counts as seen (`otherEndSeen`), whether or not the other app is there.
        return !!there && ((there.peer.online && this.sameSide(peer, there.peer) && (!this.network || edge!.polls > 0)) || (this.redialSeen && !!edge!.wasUp));
      },
      // As the engine's (`node.ts`): its link was up once in this run, and its other end's app runs again (a restart). A link
      // opened again after the old one closed was never up: it is not back, though the other app runs, until it comes up.
      linkBack: linkId => { const edge = links.get(linkId), there = edge && this.counterpart(edge); return !!there && !!edge!.wasUp && there.peer.online; },
      contactName: () => undefined,
      edges: g => new Map([...links].filter(([, e]) => e.g === g && e.kind === "edge").map(([id, e]) => [e.peer, id])),
      entries: g => new Map([...links].filter(([, e]) => e.g === g && e.kind !== "edge").map(([id, e]) => [e.peer, id])),
      openEdge: async (state, other, expect) => {
        const me = identityFromSeedB64(state.seedB64).pubKeyZ32, id = `edge:${name}:${state.id}:${other}`;
        if (!links.has(id)) links.set(id, { ...this.opened(state.id, me, other, "edge", !!expect), expected: !!expect });
        return id;
      },
      closeEdge: async linkId => { links.delete(linkId); },
      // As the engine does: an entry session whose admission is done closes when the joiner's side goes (its data
      // link drops), not on the engine's 20 s timer, which runs on the wall clock and never fires in simulated time.
      entryDone: linkId => { const edge = links.get(linkId); if (edge) edge.done = true; },
      expectPeer: linkId => { const edge = links.get(linkId); if (edge) edge.fastUntil = Math.max(edge.fastUntil, this.now + (this.network?.expectMs ?? 0)); },
      edgeNick: () => undefined,
      openEntry: async (link, role, seedB64, other) => {
        // As in the engine, one link per pair and role: opening it again returns the same one.
        const me = identityFromSeedB64(seedB64).pubKeyZ32, id = `entry:${name}:${link.g}:${other}:${role}`;
        // The other side is due any moment: an entry session looks fast (`openEntry` calls `expectPeer`).
        if (!links.has(id)) links.set(id, this.opened(link.g, me, other, role, true));
        return id;
      },
      publish: async (identity, records, background, door) => {
        this.pkarrOps++;
        this.onPkarr?.(peer, "publish", identity.pubKeyZ32, !!background, !!door);
        if (background && this.holdBackground?.(peer)) throw new DiscoveryBudgetError(1_000);
        if (this.heldReads && background && this.holdWrite?.(peer, identity.pubKeyZ32)) throw new DiscoveryBudgetError(5_000);
        if (!this.spend(peer, 2, background, true, `publish${background ? " bg" : ""}`)) {
          if (this.heldReads) throw new DiscoveryBudgetError(5_000);
          throw new Error("Discovery request budget reached; retry shortly");
        }
        if (peer.online) this.pkarr.set(identity.pubKeyZ32, structuredClone(records));
        if (this.heldReads) peer.known.set(identity.pubKeyZ32, structuredClone(records));
      },
      resolve: async (key, background, door, _back, bell) => {
        this.pkarrOps++;
        this.onPkarr?.(peer, "resolve", key, !!background, !!door, !!bell);
        if (this.failRead?.(peer, key)) throw new Error("No Pkarr relay reachable");
        if (background && this.holdBackground?.(peer)) throw new DiscoveryBudgetError(1_000);
        if ((this.heldReads && background && this.holdRead?.(peer, key)) || !this.spend(peer, 1, background, false, `resolve${background ? " bg" : ""}`)) {
          const known = peer.known.get(key);
          if (!this.heldReads) throw new Error("No Pkarr relay reachable");
          peer.heldUntil.set(key, this.now + 5_000);
          if (!known) throw new DiscoveryBudgetError(5_000);
          return structuredClone(known);
        }
        const store = this.readsFromStepStart?.(key) ? this.stepStart : this.pkarr;
        const found = peer.online ? structuredClone(store.get(key) ?? null) : null;
        peer.heldUntil.delete(key);
        if (found) peer.known.set(key, structuredClone(found));
        return found;
      },
      readHeldBackFor: key => { const until = peer.heldUntil.get(key); return until !== undefined && until > this.now ? until - this.now : undefined; },
      // A row given a place above another goes just before it; any other, to the end.
      storeMessage: async (message, _live, place) => {
        if (messages.some(m => m.id === message.id)) return false;
        // As the node's: a member's message its author deleted for everyone stays gone.
        if (message.linkId.startsWith("group:") && peer.groups?.isRemoved(message.linkId.slice("group:".length), message.id)) return false;
        const at = place === undefined ? -1 : messages.findIndex(m => m.id === places.get(place));
        if (at >= 0) messages.splice(at, 0, message);
        else messages.push(message);
        return true;
      },
      forgetFrame: async (linkId, id) => { const row = messages.find(m => m.linkId === linkId && m.id === id); if (row) delete row.frame; },
      keepFrame: async (linkId, id, frame) => { const row = messages.find(m => m.linkId === linkId && m.id === id); if (row) row.frame = frame; },
      // The history is the order rows came in: these go to its end, in this order.
      placeAgain: async (linkId, ids) => {
        for (const id of ids) {
          const i = messages.findIndex(m => m.linkId === linkId && m.id === id);
          if (i >= 0) messages.push(...messages.splice(i, 1));
        }
      },
      // The history has room above every row: the place names the row.
      placeAbove: async (linkId, id) => {
        if (!messages.some(m => m.linkId === linkId && m.id === id)) return undefined;
        places.set(places.size + 1, id);
        return places.size;
      },
      emit: () => {},
      myNick: () => peer.nick,
      staysOnline: () => !!peer.staysOnline,
      meshHubs: () => !peer.legacy,
      // As the engine counts: the links of every other group, and what groups outside this world hold.
      peerRoom: g => peer.peerBudget === undefined ? undefined : peer.peerBudget - (peer.heldElsewhere ?? 0) - [...links.values()].filter(e => e.g !== g).length,
      ...extra?.(peer),
    };
    peer.host = host;
    peer.groups = new Groups(host, peer.store, undefined, this.timings, this.random);
    // On the world's clock from the start: what it does before its first tick (a knock) is timed like the rest.
    void peer.groups.tick(this.now + (peer.clock ?? 0));
    this.peers.set(name, peer);
    return peer;
  }

  /**
   * The other end of a link: same group, keys swapped, and the matching kind. Two peers running the
   * same end (two hubs answering one joiner with the link's entry key) collide on the same rendezvous
   * identity, as they would on Pkarr: then nobody gets through.
   */
  private indexLinks(): Map<string, { peer: Peer; linkId: string }[]> {
    const index = new Map<string, { peer: Peer; linkId: string }[]>();
    for (const peer of this.peers.values()) {
      // A peer a test put in the world by hand, with links of its own: watched from now on.
      if (!(peer.links instanceof Watched)) peer.links = this.watch(new Map(peer.links));
      for (const [linkId, e] of peer.links) {
        const key = linkKey(e.kind, e.g, e.me, e.peer);
        index.set(key, [...index.get(key) ?? [], { peer, linkId }]);
      }
    }
    return index;
  }

  private watch(links: Map<string, Edge>): Watched<string, Edge> {
    const watched = new Watched<string, Edge>(links);
    watched.changed = () => { this.linkIndex = null; };
    return watched;
  }

  private counterpart(edge: Edge): { peer: Peer; linkId: string } | undefined {
    const want = edge.kind === "edge" ? "edge" : edge.kind === "host" ? "guest" : "host";
    const index = this.linkIndex ??= this.indexLinks();
    const found = index.get(linkKey(want, edge.g, edge.peer, edge.me)) ?? [];
    const same = index.get(linkKey(edge.kind, edge.g, edge.me, edge.peer)) ?? [];
    if (this.entryWinner && edge.kind !== "edge") {
      const winner = this.entryWinner;
      if (edge.kind === "guest") return found.find(f => f.peer === winner) ?? (found.length === 1 ? found[0] : undefined);
      if (same.length > 1) return [...winner.links.values()].includes(edge) && found.length === 1 ? found[0] : undefined;
    }
    return found.length === 1 && same.length === 1 ? found[0] : undefined;
  }

  /**
   * A files/3 frame on an edge (the bytes of a group's files, WISP 503), delivered as a group frame is; false when the
   * edge is down. A test that runs group files gives its peers a `groupFiles` host whose `sendFiles` calls this.
   */
  sendFiles(peer: Peer, linkId: string, frame: Record<string, unknown>): boolean {
    const edge = peer.links.get(linkId), there = edge && this.counterpart(edge);
    if (!edge || edge.kind !== "edge" || !there || !this.up(peer, edge, there)) return false;
    const data = JSON.stringify(frame);
    peer.sent.frames++; peer.sent.bytes += data.length;
    const copy = JSON.parse(data) as Record<string, unknown>;
    if (this.drop?.(peer, there.peer, copy)) return true;
    this.pending.push(there.peer.groups.filesFrame(edge.g, edge.me, there.linkId, copy));
    return true;
  }

  /** A file's bytes on an edge as a binary message (files/4): the receiver's app hears the `pf-data` frame with them as bytes. */
  sendData(peer: Peer, linkId: string, id: string, offset: number, bytes: Uint8Array): boolean {
    const edge = peer.links.get(linkId), there = edge && this.counterpart(edge);
    if (!edge || edge.kind !== "edge" || !there || !this.up(peer, edge, there)) return false;
    peer.sent.frames++; peer.sent.bytes += 2 + id.length + 8 + bytes.length;
    const frame = { t: "pf-data", id, offset, data: bytes.slice() };
    if (this.drop?.(peer, there.peer, frame)) return true;
    this.pending.push(there.peer.groups.filesFrame(edge.g, edge.me, there.linkId, frame));
    return true;
  }

  /**
   * Both ends online and reachable, and (with a `NetworkModel`) signaling done on both sides. `other` is the caller's
   * `counterpart(edge)`, not looked up again: that walks every link of every peer, and this runs for every frame sent.
   */
  private up(peer: Peer, edge: Edge, other: { peer: Peer; linkId: string }): boolean {
    const there = other.peer;
    if (!peer.online || !there.online || !this.sameSide(peer, there)) return false;
    if (edge.kind === "edge" && this.holdEdge?.(peer, there)) return false;
    // Up at once with no model: it was up, for `linkBack`, as when its signaling is done.
    if (!this.network) { edge.wasUp = true; there.links.get(other.linkId)!.wasUp = true; return true; }
    if (edge.upAt !== undefined) return true;
    const theirs = there.links.get(other.linkId)!;
    if (edge.polls < this.network.signalPolls || theirs.polls < this.network.signalPolls) return false;
    edge.upAt = theirs.upAt = this.now;
    edge.wasUp = theirs.wasUp = true;
    // Connected: each side clears its signal from its packet (a publish, best effort).
    this.spend(peer, 2); this.spend(there, 2);
    return true;
  }

  /**
   * Each side of a link that is not up polls the other's record at the pace a `LinkSession` would:
   * polls that find the other side count toward signaling; finding a fresh one (opened in the last
   * `expectMs`) makes it look fast, as `GhostLink` does on a fresh packet. Links that are up poll
   * rarely, and every poll spends the app's budget.
   */
  private signal(): void {
    const net = this.network;
    if (!net) return;
    for (const peer of this.peers.values()) {
      if (!peer.online) continue;
      for (const edge of peer.links.values()) {
        // Its presence first (a publish, retried until the budget lets it through), then polls, found or not.
        if (!edge.published) edge.published = this.spend(peer, 2, false, true, `${edge.kind} presence`);
        // Its offer or answer, once it saw the other side: retried on its own until the budget lets it through, as
        // a `LinkSession` retries a publish, while the polls go on.
        if (edge.sawPeer && !edge.signaled) edge.signaled = this.spend(peer, 2, false, true, `${edge.kind} signal`);
        const there = this.counterpart(edge);
        // The other side closed, or its app did (its data link dropped): signaling starts over.
        if (edge.upAt !== undefined && (!there || !there.peer.online || !this.sameSide(peer, there.peer))) { edge.upAt = undefined; edge.polls = 0; edge.sawPeer = edge.signaled = false; }
        // A private group's edges look more slowly as it grows (`meshEdgeIntervals`); a community's connected ones, as
        // this app holds more edges there (`communityEdgeIntervals`).
        const mesh = edge.kind === "edge" && !peer.groups.isCommunityGroup(edge.g), size = mesh ? peer.groups.meshSize(edge.g) : 0;
        const held = edge.kind === "edge" && !mesh ? [...peer.links.values()].filter(e => e.kind === "edge" && e.g === edge.g).length : 0;
        const every = edge.upAt !== undefined ? net.connectedPollMs * (mesh ? meshEdgeScale(size) : held ? communityEdgeScale(held) : 1)
          : this.now < edge.fastUntil ? net.fastPollMs : net.backgroundPollMs * (mesh ? meshEdgeScale(size, false) : 1);
        if (this.now - edge.lastPoll < every) continue;
        edge.lastPoll = this.now;
        if (!this.spend(peer, 1, false, false, `${edge.kind} poll${edge.upAt !== undefined ? " up" : this.now < edge.fastUntil ? " fast" : ""}`) || edge.upAt !== undefined) continue;
        const theirs = there && there.peer.online && this.sameSide(peer, there.peer) ? there.peer.links.get(there.linkId)! : undefined;
        if (!theirs?.published) { edge.polls = 0; edge.sawPeer = edge.signaled = false; continue; }
        if (edge.polls === 0 && this.now - theirs.openedAt < net.expectMs) edge.fastUntil = Math.max(edge.fastUntil, this.now + net.expectMs);
        // Seeing the other side is what dialing or answering it needs: a publish of the offer or answer.
        if (!edge.sawPeer) { edge.sawPeer = true; edge.signaled = this.spend(peer, 2, false, true, `${edge.kind} signal`); }
        if (!edge.signaled) continue;
        edge.polls++;
      }
    }
  }

  /** Links whose both ends exist come up: each side hears it, as a paired session announcing groups would. */
  private announce(): void {
    for (const peer of this.peers.values()) {
      if (!peer.online) { for (const edge of peer.links.values()) edge.announced = false; continue; }
      for (const [linkId, edge] of peer.links) {
        const there = this.counterpart(edge);
        if (edge.done && !there) { peer.links.delete(linkId); continue; }
        const up = !!there && this.up(peer, edge, there);
        if (up && !edge.announced) {
          edge.announced = true;
          // An edge's session agrees files/3 as it agrees groups (group files, WISP 503).
          if (edge.kind === "edge") { peer.groups.fileSession(edge.g, edge.peer, linkId, true); peer.groups.edgeReady(edge.g, edge.peer, linkId); }
          else if (edge.kind === "host") peer.groups.entryReady(edge.g, linkId, edge.peer);
        } else if (!up) {
          if (edge.announced && edge.kind === "edge") peer.groups.fileSession(edge.g, edge.peer, linkId, false);
          edge.announced = false;
        }
      }
    }
  }

  /** A slow way's next frames, in the order they were sent. */
  private slowNext(): void { for (const queue of this.slowed.values()) for (const deliver of queue.frames.splice(0, queue.per)) deliver(); }

  async settle(): Promise<void> {
    for (let i = 0; i < 500; i++) {
      this.announce();
      if (!this.slowByClock) this.slowNext();
      const batch = this.pending.splice(0);
      if (!batch.length) {
        // What the engines handed on (payments) may send more.
        await Promise.all([...this.peers.values()].map(p => p.groups.communityIdle()));
        if (!this.pending.length) break;
        continue;
      }
      await Promise.allSettled(batch);
    }
  }

  /** A peer's app opens again after it was closed: its links start over (fresh presence), as an app's do on start. */
  reopen(peer: Peer): void {
    peer.online = true;
    for (const edge of peer.links.values()) Object.assign(edge, { openedAt: this.now, fastUntil: 0, lastPoll: -Infinity, polls: 0, published: false, sawPeer: false, signaled: false, upAt: undefined });
  }

  /**
   * A peer's app starts again: a new engine on what it stored (its groups, messages and links), as an app's after a
   * quit, with nothing of the last run's memory; its links start over as `reopen` says. `killed`: the app was killed,
   * not stopped, so what its sessions would have saved within a second is not written first.
   */
  async restart(peer: Peer, killed = false): Promise<void> {
    if (!killed) await peer.groups.flush();
    peer.groups = new Groups(peer.host, peer.store, undefined, this.timings, this.random);
    await peer.groups.load();
    this.reopen(peer);
  }

  /** Time passes: every online peer runs its timers once per `stepMs`. */
  async run(ms: number, stepMs = 1000): Promise<void> {
    for (let t = 0; t < ms; t += stepMs) {
      this.now += stepMs;
      if (this.readsFromStepStart) this.stepStart = new Map(this.pkarr);
      for (const peer of this.peers.values()) if (peer.online) await peer.groups.tick(this.now + (peer.clock ?? 0));
      this.signal();
      if (this.slowByClock) this.slowNext();
      await this.settle();
    }
  }

  /** Runs until `done()` or `limitMs` of simulated time; returns the simulated time it took. */
  async until(done: () => boolean, limitMs: number, stepMs = 1000, what?: () => string): Promise<number> {
    const start = this.now;
    while (!done()) {
      if (this.now - start > limitMs) throw new Error(`Not done after ${limitMs / 1000}s of simulated time${what ? `: ${what()}` : ""}`);
      await this.run(stepMs, stepMs);
    }
    return this.now - start;
  }

  texts(peer: Peer, groupId: string): string[] { return peer.messages.filter(m => m.linkId === `group:${groupId}` && !m.event).map(m => m.text); }
  view(peer: Peer, groupId: string) { return peer.groups.views().find(v => v.id === groupId); }
  member(peer: Peer, groupId: string): boolean { return this.view(peer, groupId)?.status === "active"; }
}
