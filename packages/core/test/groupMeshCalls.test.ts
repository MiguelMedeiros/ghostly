// covers: groups.protocol.call-p2p
import { describe, expect, it } from "vitest";
import { randomBytes, toBase64Url } from "../src/bytes";
import { identityFromSeed } from "../src/identity";
import {
  GROUP_CALL_P2P_FRAME, GroupCallP2PBoard, MAX_P2P_CALL_BOX, MAX_P2P_CALL_CANDIDATES, MAX_P2P_CALL_SDP, MAX_P2P_GROUP_CALL_PEERS, P2P_CALL_CROSSING_MS, P2P_CALL_HEARTBEAT_MS,
  P2P_CALL_RATE_BURST, P2P_CALL_RATE_PER_S, P2P_CALL_TTL_MS, P2P_CALL_YIELD_WAIT_MS, groupCallP2PEpoch, isP2PCallOfferer, openGroupCallP2P, parseGroupCallP2PMessage, sealGroupCallP2P,
  type P2PCallPresence, type P2PCallSignal,
} from "../src/groupMeshCalls";

const G = "AAAAAAAAAAAAAAAAAAAAAA";
const secret = toBase64Url(randomBytes(32));
const key = () => identityFromSeed(randomBytes(32)).pubKeyZ32;
const ANA = key(), BO = key();

const presence = (action: P2PCallPresence["action"], seq: number, sessionId = "session-ana", extra: Partial<P2PCallPresence> = {}): P2PCallPresence =>
  ({ kind: "presence", action, sessionId, seq, mic: true, camera: false, screen: false, ...extra });
const signal = (seq: number, extra: Partial<P2PCallSignal> = {}): P2PCallSignal =>
  ({ kind: "signal", to: BO, fromSessionId: "session-ana", seq, signalType: "offer", sdp: "v=0\r\n", ...extra });

/** A board on a clock the test moves. */
function board() {
  let now = 1_000_000;
  const b = new GroupCallP2PBoard(() => now);
  return { b, tick: (ms: number) => { now += ms; } };
}

/** `keys` say heartbeats (`seq` from `from` up) for `P2P_CALL_CROSSING_MS`: in the call long enough that none gives way. */
function settle(b: GroupCallP2PBoard, tick: (ms: number) => void, keys: readonly string[], from = 2) {
  for (let seq = from; seq < from + P2P_CALL_CROSSING_MS / P2P_CALL_HEARTBEAT_MS; seq++) {
    tick(P2P_CALL_HEARTBEAT_MS);
    for (const k of keys) b.receive(k, presence("heartbeat", seq, "session-xx"));
  }
}

describe("group-call-p2p frames", () => {
  it("seals a presence under the epoch key, bound to the group, the epoch and the sender", () => {
    const frame = sealGroupCallP2P(G, 3, secret, ANA, presence("join", 1, "session-ana", { screen: true, screenSound: true }));
    expect(frame).toMatchObject({ t: GROUP_CALL_P2P_FRAME, g: G, e: 3 });
    expect(GROUP_CALL_P2P_FRAME).not.toBe("group-signal");
    expect(GROUP_CALL_P2P_FRAME).not.toBe("group-typing");
    expect(JSON.stringify(frame)).not.toContain("session-ana");
    expect(groupCallP2PEpoch(JSON.parse(JSON.stringify(frame)), G)).toBe(3);
    expect(openGroupCallP2P(frame, secret, ANA)).toEqual(presence("join", 1, "session-ana", { screen: true, screenSound: true }));
  });

  it("seals a signal with its SDP or candidates", () => {
    expect(openGroupCallP2P(sealGroupCallP2P(G, 0, secret, ANA, signal(2, { toSessionId: "session-bo" })), secret, ANA)).toEqual(signal(2, { toSessionId: "session-bo" }));
    const candidates = signal(3, { signalType: "candidates", sdp: undefined, candidates: ["candidate:1 1 udp 2122260223 10.0.0.2 5000 typ host"] });
    delete candidates.sdp;
    expect(openGroupCallP2P(sealGroupCallP2P(G, 0, secret, ANA, candidates), secret, ANA)).toEqual(candidates);
    const bye = signal(4, { signalType: "bye" });
    expect(openGroupCallP2P(sealGroupCallP2P(G, 0, secret, ANA, bye), secret, ANA)).toEqual({ kind: "signal", to: BO, fromSessionId: "session-ana", seq: 4, signalType: "bye" });
    const restartAsk: P2PCallSignal = { kind: "signal", to: BO, fromSessionId: "session-ana", toSessionId: "session-bo", seq: 5, signalType: "restart" };
    expect(openGroupCallP2P(sealGroupCallP2P(G, 0, secret, ANA, restartAsk), secret, ANA)).toEqual(restartAsk);
    const restartOffer = signal(6, { signalType: "restart", toSessionId: "session-bo" });
    expect(openGroupCallP2P(sealGroupCallP2P(G, 0, secret, ANA, restartOffer), secret, ANA)).toEqual(restartOffer);
  });

  it("does not open for another sender (a member replaying it on its own edge), another epoch or another secret", () => {
    const frame = sealGroupCallP2P(G, 3, secret, ANA, presence("join", 1));
    expect(openGroupCallP2P(frame, secret, BO)).toBeNull();
    expect(openGroupCallP2P({ ...frame, e: 4 }, secret, ANA)).toBeNull();
    expect(openGroupCallP2P({ ...frame, g: "BBBBBBBBBBBBBBBBBBBBBB" }, secret, ANA)).toBeNull();
    expect(openGroupCallP2P(frame, toBase64Url(randomBytes(32)), ANA)).toBeNull();
    expect(openGroupCallP2P(frame, secret, "not-a-key")).toBeNull();
  });

  it("refuses to seal a message whose box would be over the size every receiver drops", () => {
    // An all-ASCII SDP at its bound fits; the same count of two-byte characters seals past the box.
    const fits = sealGroupCallP2P(G, 0, secret, ANA, signal(1, { sdp: "v".repeat(MAX_P2P_CALL_SDP) }));
    expect(fits.c.length).toBeLessThanOrEqual(MAX_P2P_CALL_BOX);
    expect(() => sealGroupCallP2P(G, 0, secret, ANA, signal(1, { sdp: "é".repeat(MAX_P2P_CALL_SDP) }))).toThrow(RangeError);
  });

  it("refuses what is not a frame for this group", () => {
    const frame = sealGroupCallP2P(G, 1, secret, ANA, presence("heartbeat", 1));
    expect(groupCallP2PEpoch(frame, "BBBBBBBBBBBBBBBBBBBBBB")).toBeNull();
    for (const bad of [null, "x", { ...frame, t: "group-typing" }, { ...frame, t: "group-signal" }, { ...frame, e: -1 }, { ...frame, e: 1.5 }, { ...frame, n: 3 }, { ...frame, c: "a".repeat(MAX_P2P_CALL_BOX + 1) }])
      expect(groupCallP2PEpoch(bad, G)).toBeNull();
    expect(groupCallP2PEpoch({ ...frame, c: "a".repeat(MAX_P2P_CALL_BOX) }, G)).toBe(1);
  });

  it("keeps only messages in shape, with only their own fields", () => {
    const ok = presence("join", 0);
    expect(parseGroupCallP2PMessage({ ...ok, extra: 1 }, ANA)).toEqual(ok);
    for (const bad of [
      { ...ok, action: "dance" }, { ...ok, sessionId: "short" }, { ...ok, sessionId: "x".repeat(65) }, { ...ok, sessionId: "has space!" }, { ...ok, seq: -1 }, { ...ok, seq: 1.5 },
      { ...ok, mic: "yes" }, { ...ok, camera: undefined }, { ...ok, screenSound: 1 }, { kind: "other" }, [], null,
    ]) expect(parseGroupCallP2PMessage(bad, ANA)).toBeNull();
    const s = signal(1);
    for (const bad of [
      { ...s, to: "bo" }, { ...s, to: ANA }, { ...s, to: BO.toUpperCase() }, { ...s, fromSessionId: "x" }, { ...s, toSessionId: 5 }, { ...s, signalType: "hello" },
      { ...s, sdp: undefined }, { ...s, signalType: "answer", sdp: undefined }, { ...s, sdp: "" }, { ...s, sdp: "v".repeat(MAX_P2P_CALL_SDP + 1) },
      { ...s, signalType: "restart", sdp: 3 }, { ...s, signalType: "restart", sdp: "" }, { ...s, signalType: "restart", sdp: "v".repeat(MAX_P2P_CALL_SDP + 1) },
      { ...s, signalType: "candidates", candidates: [] }, { ...s, signalType: "candidates", candidates: Array(MAX_P2P_CALL_CANDIDATES + 1).fill("c") },
      { ...s, signalType: "candidates", candidates: ["c".repeat(513)] }, { ...s, signalType: "candidates", candidates: [1] },
    ]) expect(parseGroupCallP2PMessage(bad, ANA)).toBeNull();
    // A bye or an answerer's restart ask carries no SDP; an SDP beside candidates is dropped.
    expect(parseGroupCallP2PMessage({ ...s, signalType: "bye" }, ANA)).not.toHaveProperty("sdp");
    expect(parseGroupCallP2PMessage({ kind: "signal", to: BO, fromSessionId: "session-ana", seq: 1, signalType: "restart" }, ANA)).toEqual({
      kind: "signal", to: BO, fromSessionId: "session-ana", seq: 1, signalType: "restart",
    });
    expect(parseGroupCallP2PMessage({ ...s, signalType: "candidates", candidates: ["c"] }, ANA)).not.toHaveProperty("sdp");
  });
});

describe("isP2PCallOfferer", () => {
  it("names exactly one offerer of any two members, the same on both sides", () => {
    for (let i = 0; i < 50; i++) {
      const a = key(), b = key();
      expect(isP2PCallOfferer(a, b)).toBe(!isP2PCallOfferer(b, a));
      expect(isP2PCallOfferer(a, b)).toBe(a < b);
    }
    expect(isP2PCallOfferer(ANA, ANA)).toBe(false);
    expect(isP2PCallOfferer("ybndrfg", "ybndrfh")).toBe(true);
  });
});

describe("GroupCallP2PBoard", () => {
  it("shows who joined with what they send, and drops them on leave", () => {
    const { b, tick } = board();
    expect(b.receive(ANA, presence("join", 1, "session-ana", { camera: true }))).toBe("ok");
    tick(1);
    expect(b.receive(BO, presence("join", 1, "session-bo", { screen: true, screenSound: true }))).toBe("ok");
    expect(b.participants().map((p) => [p.member, p.camera, p.screen, p.screenSound])).toEqual([[ANA, true, false, false], [BO, false, true, true]]);
    expect(b.receive(ANA, presence("leave", 2))).toBe("ok");
    expect(b.participants().map((p) => p.member)).toEqual([BO]);
  });

  it("drops a frame whose seq is not above the last one of its session", () => {
    const { b } = board();
    expect(b.receive(ANA, presence("join", 5))).toBe("ok");
    expect(b.receive(ANA, presence("heartbeat", 5))).toBe("replayed");
    expect(b.receive(ANA, presence("heartbeat", 4))).toBe("replayed");
    expect(b.receive(ANA, signal(5))).toBe("replayed");
    expect(b.receive(ANA, signal(6))).toBe("ok");
    expect(b.receive(ANA, presence("leave", 7))).toBe("ok");
    // The join replayed after the leave does not bring the ended session back.
    expect(b.receive(ANA, presence("join", 5))).toBe("replayed");
    expect(b.participants()).toEqual([]);
    // A new session starts its own count.
    expect(b.receive(ANA, presence("join", 0, "session-ana-2"))).toBe("ok");
    expect(b.participants().map((p) => p.sessionId)).toEqual(["session-ana-2"]);
  });

  it("takes a signal only from a session in the call", () => {
    const { b } = board();
    expect(b.receive(ANA, signal(1))).toBe("unknown");
    b.receive(ANA, presence("join", 2));
    expect(b.receive(ANA, signal(3, { fromSessionId: "session-other" }))).toBe("unknown");
    expect(b.receive(ANA, signal(4))).toBe("ok");
  });

  it("while this app only watches, holds 8 members, refuses the ninth and keeps those in", () => {
    const { b, tick } = board();
    // The ninth's key sorts first: those in for 30 s and more stay all the same.
    const [ninth, ...keys] = Array.from({ length: MAX_P2P_GROUP_CALL_PEERS + 1 }, key).sort();
    for (const k of keys) { expect(b.receive(k, presence("join", 1, "session-xx"))).toBe("ok"); tick(1); }
    settle(b, tick, keys);
    expect(b.receive(ninth, presence("join", 1, "session-xx"))).toBe("full");
    expect(b.receive(ninth, presence("heartbeat", 2, "session-xx"))).toBe("full");
    expect(b.participants().map((p) => p.member)).toEqual(keys);
    // Someone in it still updates; once one leaves, the ninth gets in.
    expect(b.receive(keys[0], presence("heartbeat", 9, "session-xx", { mic: false }))).toBe("ok");
    expect(b.receive(keys[1], presence("leave", 9, "session-xx"))).toBe("ok");
    expect(b.receive(ninth, presence("join", 3, "session-xx"))).toBe("ok");
    expect(b.participants()).toHaveLength(MAX_P2P_GROUP_CALL_PEERS);
  });

  it("while this app is in the call, holds 7 others: the 8th other is refused", () => {
    const { b, tick } = board();
    const keys = Array.from({ length: MAX_P2P_GROUP_CALL_PEERS }, key);
    expect(b.join(key())).toBe(true);
    for (const k of keys.slice(0, MAX_P2P_GROUP_CALL_PEERS - 1)) { expect(b.receive(k, presence("join", 1, "session-xx"))).toBe("ok"); tick(1); }
    settle(b, tick, keys.slice(0, MAX_P2P_GROUP_CALL_PEERS - 1));
    const eighth = keys[MAX_P2P_GROUP_CALL_PEERS - 1];
    expect(b.receive(eighth, presence("join", 1, "session-xx"))).toBe("full");
    expect(b.participants()).toHaveLength(MAX_P2P_GROUP_CALL_PEERS - 1);
    // Once this app leaves, it only watches and the place is free.
    b.leave();
    expect(b.joined).toBe(false);
    expect(b.receive(eighth, presence("join", 2, "session-xx"))).toBe("ok");
    // With 8 others in, this app does not join.
    expect(b.join(key())).toBe(false);
    settle(b, tick, keys, 10);
    expect(b.receive(key(), presence("join", 1, "session-xx"))).toBe("full");
  });

  it("a bye takes its sender out at once, and its session does not come back", () => {
    const { b } = board();
    b.receive(ANA, presence("join", 1));
    b.receive(BO, presence("join", 1, "session-bo"));
    expect(b.receive(ANA, signal(2, { signalType: "bye", sdp: undefined }))).toBe("ok");
    expect(b.participants().map((p) => p.member)).toEqual([BO]);
    expect(b.receive(ANA, signal(3))).toBe("unknown");
    expect(b.receive(ANA, presence("heartbeat", 2))).toBe("replayed");
    expect(b.participants().map((p) => p.member)).toEqual([BO]);
  });

  it("takes out a member not heard from for 30 s; a heartbeat keeps it in", () => {
    const { b, tick } = board();
    b.receive(ANA, presence("join", 1));
    b.receive(BO, presence("join", 1, "session-bo"));
    for (let i = 2; i <= 4; i++) { tick(P2P_CALL_HEARTBEAT_MS); b.receive(ANA, presence("heartbeat", i)); }
    expect(b.participants().map((p) => p.member)).toEqual([ANA]);
    tick(P2P_CALL_TTL_MS - 1);
    expect(b.expire()).toBe(false);
    tick(1);
    expect(b.expire()).toBe(true);
    expect(b.participants()).toEqual([]);
  });

  it("frees a place when someone expires", () => {
    const { b, tick } = board();
    const all = Array.from({ length: MAX_P2P_GROUP_CALL_PEERS + 1 }, key).sort();
    // The newcomer's key sorts last: it gives way to those who came in just now too.
    const keys = all.slice(0, MAX_P2P_GROUP_CALL_PEERS), last = all[MAX_P2P_GROUP_CALL_PEERS];
    for (const k of keys) b.receive(k, presence("join", 1, "session-xx"));
    expect(b.receive(last, presence("join", 1))).toBe("full");
    tick(P2P_CALL_TTL_MS);
    expect(b.receive(last, presence("join", 2))).toBe("ok");
    expect(b.participants().map((p) => p.member)).toEqual([last]);
  });

  it("removeMember takes a member out at once", () => {
    const { b } = board();
    b.receive(ANA, presence("join", 1));
    b.receive(BO, presence("join", 1, "session-bo"));
    b.removeMember(ANA);
    expect(b.participants().map((p) => p.member)).toEqual([BO]);
    b.clear();
    expect(b.participants()).toEqual([]);
  });

  it("holds a member flooding frames at its rate, and nobody else", () => {
    const { b, tick } = board();
    b.receive(ANA, presence("join", 0));
    let seq = 1;
    for (let i = 1; i < P2P_CALL_RATE_BURST; i++) expect(b.receive(ANA, signal(seq++))).toBe("ok");
    expect(b.receive(ANA, signal(seq++))).toBe("limited");
    expect(b.receive(BO, presence("join", 1, "session-bo"))).toBe("ok");
    tick(1000 / P2P_CALL_RATE_PER_S);
    expect(b.receive(ANA, signal(seq++))).toBe("ok");
    expect(b.receive(ANA, signal(seq++))).toBe("limited");
    // Refilled up to the burst, never past it.
    tick(60_000);
    for (let i = 0; i < P2P_CALL_RATE_BURST; i++) expect(b.receive(ANA, presence("heartbeat", seq++))).toBe("ok");
    expect(b.receive(ANA, presence("heartbeat", seq))).toBe("limited");
  });

  /**
   * Members on boards of their own: `settled` in the call for 30 s, then `newcomers` all join at once (each saw only the
   * settled ones), every board hearing the others' joins in the order `orderOf` gives it, and a `watcher` out of the
   * call too. `fresh`: the settled ones are in for 2 minutes, and the newcomers' and the watcher's boards (an app just
   * started, or back after a reconnect) hear them first by one round of heartbeats, 2 s before the joins. Then those who
   * gave way say a heartbeat their page had not held back, and leave; everyone in says heartbeats. What each one works
   * out the call to be: the others its board holds, and itself while it is in.
   */
  function crossing(settled: readonly string[], newcomers: readonly string[], orderOf: (board: string, joins: string[]) => string[], fresh = false) {
    let now = 1_000_000, seq = 1;
    const watcher = key();
    const boards = new Map([...settled, ...newcomers, watcher].map((k) => [k, new GroupCallP2PBoard(() => now)] as const));
    const say = (from: string, action: P2PCallPresence["action"], to: Iterable<string> = boards.keys()) => {
      const verdicts: string[] = [];
      for (const k of to) if (k !== from) verdicts.push(boards.get(k)!.receive(from, presence(action, seq, `session-${from.slice(0, 12)}`)));
      seq++;
      return verdicts;
    };
    const early = fresh ? settled : [...boards.keys()];
    for (const k of settled) { expect(boards.get(k)!.join(k)).toBe(true); say(k, "join", early); now += 100; }
    const rounds = (fresh ? 120_000 : P2P_CALL_CROSSING_MS) / P2P_CALL_HEARTBEAT_MS;
    for (let i = 1; i <= rounds; i++) { now += P2P_CALL_HEARTBEAT_MS; for (const k of settled) say(k, "heartbeat", i < rounds ? early : boards.keys()); }
    if (fresh) now += 2_000;
    for (const k of newcomers) expect(boards.get(k)!.join(k)).toBe(true);
    for (const [k] of boards) for (const from of orderOf(k, newcomers.filter((n) => n !== k))) { say(from, "join", [k]); now += 50; }
    const out = newcomers.filter((k) => !boards.get(k)!.joined);
    for (const k of out) expect(say(k, "heartbeat").filter((v) => v !== "full")).toEqual([]);
    for (const k of out) say(k, "leave");
    for (let i = 0; i < 3; i++) { now += P2P_CALL_HEARTBEAT_MS; for (const k of [...settled, ...newcomers]) if (boards.get(k)!.joined) say(k, "heartbeat"); }
    const call = (k: string) => [...boards.get(k)!.participants().map((p) => p.member), ...(boards.get(k)!.joined ? [k] : [])].sort();
    return { out, calls: [...boards.keys()].map(call), boards };
  }

  /** Every permutation of `xs`. */
  const permutations = <T,>(xs: readonly T[]): T[][] => xs.length <= 1 ? [[...xs]] : xs.flatMap((x, i) => permutations([...xs.slice(0, i), ...xs.slice(i + 1)]).map((rest) => [x, ...rest]));

  it("two joins that cross into a call of 7: every member works out the same 8, whatever order it heard them in", () => {
    for (const fresh of [false, true]) for (let draw = 0; draw < 4; draw++) {
      const settled = Array.from({ length: MAX_P2P_GROUP_CALL_PEERS - 1 }, key), newcomers = [key(), key()];
      const first = [...newcomers].sort()[0];
      const expected = [...settled, first].sort();
      // Each of the 8 boards that hears both joins (the 7 in the call, and one watching) hears h first or i first.
      for (let orders = 0; orders < 2 ** MAX_P2P_GROUP_CALL_PEERS; orders++) {
        const hearers = [...settled];
        const { out, calls } = crossing(settled, newcomers, (board, joins) => {
          const bit = hearers.indexOf(board);
          return joins.length === 2 && ((bit === -1 ? orders >> 7 : orders >> bit) & 1) ? [...joins].reverse() : joins;
        }, fresh);
        expect(out).toEqual(newcomers.filter((k) => k !== first));
        for (const c of calls) expect(c).toEqual(expected);
      }
    }
  });

  it("three joins that cross into a call of 6: the two whose keys sort first are in, on every member", () => {
    let seed = 7;
    const random = () => { seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31; return seed / 2 ** 31; };
    for (const fresh of [false, true]) for (let draw = 0; draw < 200; draw++) {
      const settled = Array.from({ length: MAX_P2P_GROUP_CALL_PEERS - 2 }, key), newcomers = [key(), key(), key()];
      const expected = [...settled, ...[...newcomers].sort().slice(0, 2)].sort();
      const { out, calls } = crossing(settled, newcomers, (_board, joins) => { const all = permutations(joins); return all[Math.floor(random() * all.length)]; }, fresh);
      expect(out).toEqual([[...newcomers].sort()[2]]);
      for (const c of calls) expect(c).toEqual(expected);
    }
  });

  it("two joins from apps that only just heard a call of 7 settled for 2 minutes (keys sorting after both): the same 8 everywhere", () => {
    const [h, i, ...settled] = Array.from({ length: MAX_P2P_GROUP_CALL_PEERS + 1 }, key).sort();
    for (const order of [[h, i], [i, h]]) {
      // h and i open the app (or come back after a reconnect), hear one round of heartbeats, and join 2 s later.
      const { out, calls, boards } = crossing(settled, [h, i], (_board, joins) => order.filter((k) => joins.includes(k)), true);
      // The settled members were in long before this board heard them: none of them gives way, on h's board either.
      expect(boards.get(h)!.joined).toBe(true);
      expect(boards.get(h)!.participants().map((p) => p.member).sort()).toEqual([...settled].sort());
      // i gives way on its own app too, and each of its heartbeats is refused by every member (checked in `crossing`).
      expect(boards.get(i)!.joined).toBe(false);
      expect(out).toEqual([i]);
      for (const c of calls) expect(c).toEqual([...settled, h].sort());
    }
  });

  it("only a join this board heard counts as crossing: a session first heard by heartbeat, or this app's own heartbeat, does not give way", () => {
    const [h, ...keys] = Array.from({ length: MAX_P2P_GROUP_CALL_PEERS + 1 }, key).sort();
    const mine = keys.pop()!;
    // This app (its key sorts last) is back after its engine started again: its page's heartbeat takes its place.
    const { b, tick } = board();
    for (const k of keys) b.receive(k, presence("heartbeat", 5, "session-xx"));
    expect(b.join(mine, "heartbeat")).toBe(true);
    tick(1_000);
    expect(b.receive(h, presence("join", 1, "session-h"))).toBe("full");
    expect(b.joined).toBe(true);
    expect(b.participants().map((p) => p.member).sort()).toEqual([...keys].sort());
    // Its own join is one it heard: there it gives way to h.
    const fresh = board();
    for (const k of keys) fresh.b.receive(k, presence("heartbeat", 5, "session-xx"));
    expect(fresh.b.join(mine)).toBe(true);
    fresh.tick(1_000);
    expect(fresh.b.receive(h, presence("join", 1, "session-h"))).toBe("ok");
    expect(fresh.b.joined).toBe(false);
  });

  it("weighs a refused member's heartbeat again: one refused while a place was still taken gets in over a later join", () => {
    const { b, tick } = board();
    const [h, i, ...keys] = Array.from({ length: MAX_P2P_GROUP_CALL_PEERS + 2 }, key).sort();
    for (const k of keys) b.receive(k, presence("join", 1, "session-xx"));
    settle(b, tick, keys);
    // h's join comes before the leave that frees a place, i's after it.
    expect(b.receive(h, presence("join", 1, "session-h"))).toBe("full");
    expect(b.receive(keys[0], presence("leave", 9, "session-xx"))).toBe("ok");
    expect(b.receive(i, presence("join", 1, "session-i"))).toBe("ok");
    tick(P2P_CALL_HEARTBEAT_MS);
    // h's key sorts first: i, in for less than 30 s, gives way, as on every member that heard i first.
    expect(b.receive(h, presence("heartbeat", 2, "session-h"))).toBe("ok");
    expect(b.receive(i, presence("heartbeat", 2, "session-i"))).toBe("full");
    expect(b.participants().map((p) => p.member).sort()).toEqual([h, ...keys.slice(1)].sort());
  });
});

/**
 * Members on boards of their own, on one clock (WISP 603 § The call): `say` hands a presence to every board but those
 * `cut` keeps it from, and `connect` stands for the pages, each member in the call signalling every member its board
 * has in the call. `call(k)` is what `k` works out the call to be: the others its board holds, and itself while it is in.
 */
function boards(keys: readonly string[]) {
  let now = 1_000_000, seq = 1;
  const all = new Map(keys.map((k) => [k, new GroupCallP2PBoard(() => now)] as const));
  const session = (k: string) => `session-${k.slice(0, 12)}`;
  let cut: (from: string, to: string) => boolean = () => false;
  const say = (from: string, action: P2PCallPresence["action"]) => {
    const verdicts = new Map<string, string>();
    for (const [to, b] of all) if (to !== from && !cut(from, to)) verdicts.set(to, b.receive(from, presence(action, seq, session(from))));
    seq++;
    return verdicts;
  };
  const connect = () => {
    for (const [from, b] of all) if (b.joined) for (const p of b.participants()) if (!cut(from, p.member)) {
      all.get(p.member)!.receive(from, { kind: "signal", to: p.member, fromSessionId: session(from), toSessionId: p.sessionId, seq: seq++, signalType: "candidates", candidates: ["c"] });
    }
  };
  /** One round of heartbeats from everyone in the call on its own board, `order` first. */
  const beat = (order: readonly string[] = []) => {
    now += P2P_CALL_HEARTBEAT_MS;
    for (const k of [...order, ...keys.filter((k) => !order.includes(k))]) if (all.get(k)!.joined) say(k, "heartbeat");
  };
  const call = (k: string) => [...all.get(k)!.participants().map((p) => p.member), ...(all.get(k)!.joined ? [k] : [])].sort();
  /** Every distinct call those in one work out. */
  const calls = () => new Set(keys.filter((k) => all.get(k)!.joined).map((k) => JSON.stringify(call(k))));
  return {
    all, say, connect, beat, call, calls,
    board: (k: string) => all.get(k)!,
    tick: (ms: number) => { now += ms; },
    cutOff: (f: (from: string, to: string) => boolean) => { cut = f; },
  };
}

describe("GroupCallP2PBoard: an app whose own place came after the 8 gives it away", () => {
  it("an app that joins a call of 8 it heard only 7 of is out once it hears the 8th, and every board agrees on the same 8", () => {
    for (let draw = 0; draw < 20; draw++) {
      // n's key sorts first: no crossing join it weighs keys against gives way to it. m is one of the 8, n has not heard it yet.
      const [n, ...eight] = Array.from({ length: MAX_P2P_GROUP_CALL_PEERS + 1 }, key).sort();
      const m = eight[draw % eight.length];
      const w = boards([n, ...eight]);
      // m's frames do not reach n yet (n's app just started, or its edge to m is still coming up).
      w.cutOff((from, to) => from === m && to === n);
      for (const k of eight) { expect(w.board(k).join(k)).toBe(true); w.say(k, "join"); }
      for (let t = 0; t < 12; t++) w.beat();
      expect(w.board(n).participants()).toHaveLength(MAX_P2P_GROUP_CALL_PEERS - 1);
      // n sees 7 and joins: every one of the 8 refuses it.
      expect(w.board(n).join(n)).toBe(true);
      expect([...w.say(n, "join").values()]).toEqual(Array(MAX_P2P_GROUP_CALL_PEERS).fill("full"));
      w.cutOff(() => false);
      w.beat();
      w.connect();
      // m's first heartbeat on n's board: m was in from before n. n waits a heartbeat's time for a member's signal, and
      // none comes: none of the 8 has n in the call.
      expect(w.board(n).joined).toBe(true);
      expect(w.call(n)).not.toContain(m);
      w.beat();
      expect(w.board(n).joined).toBe(false);
      expect(w.call(n)).toEqual([...eight].sort());
      for (let t = 0; t < 12; t++) w.beat();
      expect([...w.calls()]).toEqual([JSON.stringify([...eight].sort())]);
      expect(w.board(n).joined).toBe(false);
    }
  });

  it("an app back after a minute asleep, whose place was taken meanwhile, gives it away on its own board too", () => {
    for (const zFirst of [false, true]) for (let draw = 0; draw < 4; draw++) {
      // s sorts first and z, who takes its place, last: the crossing rule would keep s.
      const [s, ...rest] = Array.from({ length: MAX_P2P_GROUP_CALL_PEERS + 1 }, key).sort();
      const z = rest.pop()!, seven = rest;
      const w = boards([s, ...seven, z]);
      for (const k of [s, ...seven]) { w.board(k).join(k); w.say(k, "join"); }
      for (let t = 0; t < 6; t++) w.beat();
      // s's laptop sleeps: nothing comes or goes. The others take s out after 30 s, and z joins the 7 they see.
      w.cutOff((from, to) => from === s || to === s);
      w.tick(31_000);
      for (const k of seven) w.say(k, "heartbeat");
      expect(w.board(z).join(z)).toBe(true);
      w.say(z, "join");
      for (let t = 0; t < 4; t++) w.beat();
      // s wakes: its engine let its own place go (unheard 30 s), and its page's heartbeat takes it again.
      w.cutOff(() => false);
      w.board(s).expire();
      w.board(s).leave();
      expect(w.board(s).join(s, "heartbeat")).toBe(true);
      expect([...w.say(s, "heartbeat").values()]).toEqual(Array(MAX_P2P_GROUP_CALL_PEERS).fill("full"));
      // Whether z (first heard by a heartbeat) or one of the 7 (in the call before s took its place again) is its ninth:
      // no member signals s while it waits a heartbeat's time, so it gives its place away.
      w.beat(zFirst ? [z] : []);
      w.connect();
      expect(w.board(s).joined).toBe(true);
      w.beat();
      expect(w.board(s).joined).toBe(false);
      for (let t = 0; t < 6; t++) w.beat();
      expect(w.call(s)).toEqual([...seven, z].sort());
      expect([...w.calls()]).toEqual([JSON.stringify([...seven, z].sort())]);
    }
  });

  it("two apps that cannot hear each other join a call of 7 within 30 s: only the one the others count out gives way", () => {
    for (const draw of [0, 1, 2, 3]) {
      const settled = Array.from({ length: MAX_P2P_GROUP_CALL_PEERS - 1 }, key);
      const [lo, hi] = [key(), key()].sort();
      // a joins first; the others weigh the two crossing joins by key, so the one sorting first is in either way.
      const [a, x] = draw % 2 ? [hi, lo] : [lo, hi];
      const w = boards([...settled, a, x]);
      for (const k of settled) { w.board(k).join(k); w.say(k, "join"); }
      for (let t = 0; t < 12; t++) w.beat();
      w.cutOff((from, to) => (from === a && to === x) || (from === x && to === a));
      expect(w.board(a).join(a)).toBe(true);
      w.say(a, "join");
      w.tick(1_000);
      expect(w.board(x).join(x)).toBe(true);
      w.say(x, "join");
      // Each page connects to those its board has in the call; a member signals only one it has in the call.
      w.connect();
      w.tick(2_000);
      w.cutOff(() => false);
      for (let t = 0; t < 6; t++) { w.beat(draw < 2 ? [a] : [x]); w.connect(); }
      expect({ lo: w.board(lo).joined, hi: w.board(hi).joined }).toEqual({ lo: true, hi: false });
      expect([...w.calls()]).toEqual([JSON.stringify([...settled, lo].sort())]);
    }
  });

  it("keeps its place against a ninth it refused, once a member signalled it, or once its place is 30 s old", () => {
    const [me, ...rest] = Array.from({ length: MAX_P2P_GROUP_CALL_PEERS + 1 }, key).sort();
    const ninth = rest.pop()!, seven = rest;
    const start = () => {
      const { b, tick } = board();
      for (const k of seven) b.receive(k, presence("join", 1, "session-xx"));
      settle(b, tick, seven);
      expect(b.join(me)).toBe(true);
      tick(1_000);
      return { b, tick };
    };
    // Its join crossed this app's, and its key sorts last: refused, and so is its heartbeat after.
    const crossed = start();
    expect(crossed.b.receive(ninth, presence("join", 1, "session-n"))).toBe("full");
    expect(crossed.b.receive(ninth, presence("heartbeat", 2, "session-n"))).toBe("full");
    expect(crossed.b.joined).toBe(true);
    // A member signalled this app: it has it in the call, so the others count this app among their 8.
    const held = start();
    expect(held.b.receive(seven[0], { ...signal(20, { to: me, fromSessionId: "session-xx" }) })).toBe("ok");
    expect(held.b.receive(ninth, presence("heartbeat", 5, "session-n"))).toBe("full");
    expect(held.b.joined).toBe(true);
    // Its place is 30 s old: settled, as a join heard 30 s ago is.
    const old = start();
    settle(old.b, old.tick, seven, 20);
    expect(old.b.receive(ninth, presence("heartbeat", 5, "session-n"))).toBe("full");
    expect(old.b.joined).toBe(true);
    // Within those 30 s, unsignalled, a ninth first heard by a heartbeat came first: refused while this app waits a
    // heartbeat's time for a member's signal, then in, on its next presence or anyone's.
    const fresh = start();
    expect(fresh.b.receive(ninth, presence("heartbeat", 5, "session-n"))).toBe("full");
    expect(fresh.b.joined).toBe(true);
    fresh.tick(P2P_CALL_YIELD_WAIT_MS - 1);
    expect(fresh.b.receive(ninth, presence("heartbeat", 6, "session-n"))).toBe("full");
    expect(fresh.b.joined).toBe(true);
    fresh.tick(1);
    expect(fresh.b.receive(ninth, presence("heartbeat", 7, "session-n"))).toBe("ok");
    expect(fresh.b.joined).toBe(false);
    expect(fresh.b.participants().map((p) => p.member).sort()).toEqual([...seven, ninth].sort());
    const other = start();
    expect(other.b.receive(ninth, presence("heartbeat", 5, "session-n", { camera: true }))).toBe("full");
    other.tick(P2P_CALL_YIELD_WAIT_MS);
    expect(other.b.receive(seven[0], presence("heartbeat", 30, "session-xx"))).toBe("ok");
    expect(other.b.joined).toBe(false);
    expect(other.b.participants().find((p) => p.member === ninth)).toMatchObject({ sessionId: "session-n", camera: true });
  });
});

describe("GroupCallP2PBoard: heartbeats said to one app alone do not put it out of the call", () => {
  it("a member out of a call of 7 says made-up sessions to the newcomer alone: the newcomer keeps its place, and joins again after", () => {
    for (const fresh of [false, true]) for (let draw = 0; draw < 10; draw++) {
      // x's key sorts first, so it offers to every member; m, a member not in the call, sorts last.
      const [x, ...rest] = Array.from({ length: MAX_P2P_GROUP_CALL_PEERS + 1 }, key).sort();
      const m = rest.pop()!, seven = rest, eight = [x, ...seven].sort();
      const w = boards([x, ...seven, m]);
      for (const k of seven) { expect(w.board(k).join(k)).toBe(true); w.say(k, "join"); }
      for (let t = 0; t < 4; t++) w.beat();
      expect(w.board(x).join(x)).toBe(true);
      expect([...w.say(x, "join").values()]).toEqual(Array(MAX_P2P_GROUP_CALL_PEERS).fill("ok"));
      // Before any member signals x, m says heartbeats to x alone, of one made-up session or a new one each time.
      let seq = 1, lies = 0;
      const lie = () => w.board(x).receive(m, presence("heartbeat", seq++, fresh ? `made-up-${lies++}` : "made-up-0"));
      for (let i = 0; i < 5; i++) { expect(lie()).toBe("full"); w.tick(200); }
      expect(w.board(x).joined).toBe(true);
      expect(w.call(x)).toEqual(eight);
      // The 7 have x in the call, and their pages connect to it: x keeps its place whatever m says after.
      w.connect();
      for (let t = 0; t < 6; t++) { w.beat(); w.connect(); expect(lie()).toBe("full"); }
      expect(w.board(x).joined).toBe(true);
      expect([...w.calls()]).toEqual([JSON.stringify(eight)]);
      // m is nowhere on x's board: x leaves and joins again into the 7.
      w.board(x).leave();
      w.say(x, "leave");
      expect(w.call(x)).toEqual([...seven].sort());
      expect(w.board(x).join(x)).toBe(true);
      expect([...w.say(x, "join").values()]).toEqual(Array(MAX_P2P_GROUP_CALL_PEERS).fill("ok"));
      expect(lie()).toBe("full");
      w.connect();
      for (let t = 0; t < 4; t++) { w.beat(); w.connect(); expect(lie()).toBe("full"); }
      expect(w.board(x).joined).toBe(true);
      expect([...w.calls()]).toEqual([JSON.stringify(eight)]);
    }
  });

  it("one signal from a member in the call while this app waits keeps its place, the moment before the wait ends too", () => {
    const [me, ...rest] = Array.from({ length: MAX_P2P_GROUP_CALL_PEERS + 1 }, key).sort();
    const ninth = rest.pop()!, seven = rest;
    const { b, tick } = board();
    for (const k of seven) b.receive(k, presence("join", 1, "session-xx"));
    settle(b, tick, seven);
    expect(b.join(me)).toBe(true);
    expect(b.receive(ninth, presence("heartbeat", 5, "session-n"))).toBe("full");
    tick(P2P_CALL_YIELD_WAIT_MS - 1);
    expect(b.receive(seven[3], signal(20, { to: me, fromSessionId: "session-xx", signalType: "answer" }))).toBe("ok");
    tick(1);
    for (let s = 6; s < 12; s++) {
      for (const k of seven) b.receive(k, presence("heartbeat", 20 + s, "session-xx"));
      expect(b.receive(ninth, presence("heartbeat", s, "session-n"))).toBe("full");
      tick(P2P_CALL_HEARTBEAT_MS);
    }
    expect(b.joined).toBe(true);
    expect(b.participants().map((p) => p.member)).not.toContain(ninth);
  });
});

describe("GroupCallP2PBoard: a made-up join or heartbeat said to one app alone, as a join that crossed its own", () => {
  it("a limit, pinned: a made-up join or heartbeat from a member out of the call whose key sorts first still puts the newcomer out at once, and keeps it out while the lies last", () => {
    // WISP 603 § The call, "Size", second limit. The newcomer takes it for a join that crossed its own (a heartbeat: one
    // whose join was lost on the way), and gives way at once with no wait: in an honest crossing, a member that heard the
    // newcomer's join first signals it before the crossing join reaches that member, so a signal does not keep the place
    // there. Once out, the newcomer only watches the call, and counts the liar among the 8 for as long as it hears it
    // (the third limit).
    for (const said of ["join", "heartbeat"] as const) for (const signalled of [false, true]) for (let draw = 0; draw < 5; draw++) {
      // m, a member not in the call, sorts first; x, the newcomer, last.
      const [m, ...rest] = Array.from({ length: MAX_P2P_GROUP_CALL_PEERS + 1 }, key).sort();
      const x = rest.pop()!, seven = rest.sort();
      const w = boards([x, ...seven, m]);
      for (const k of seven) { expect(w.board(k).join(k)).toBe(true); w.say(k, "join"); }
      for (let t = 0; t < 4; t++) w.beat();
      expect(w.board(x).join(x)).toBe(true);
      expect([...w.say(x, "join").values()]).toEqual(Array(MAX_P2P_GROUP_CALL_PEERS).fill("ok"));
      // The 7 have x in the call; their signals reach x, or not yet.
      if (signalled) w.connect();
      w.tick(500);
      let seq = 1;
      expect(w.board(x).receive(m, presence(said, seq++, "made-up"))).toBe("ok");
      expect(w.board(x).joined).toBe(false);
      w.say(x, "leave");
      expect([...w.calls()]).toEqual([JSON.stringify(seven)]);
      // m heartbeats x alone: x lists it with the 7 and cannot join again.
      for (let t = 0; t < 4; t++) {
        w.beat();
        expect(w.board(x).receive(m, presence("heartbeat", seq++, "made-up"))).toBe("ok");
        expect(w.call(x)).toEqual([m, ...seven].sort());
        expect(w.board(x).join(x)).toBe(false);
      }
      for (const k of seven) expect(w.call(k)).not.toContain(m);
      // Once m goes quiet for 30 s, x joins the 7 again.
      for (let t = 0; t < 3; t++) w.beat();
      expect(w.board(x).join(x)).toBe(true);
      expect([...w.say(x, "join").values()]).toEqual(Array(MAX_P2P_GROUP_CALL_PEERS).fill("ok"));
      expect([...w.calls()]).toEqual([JSON.stringify([x, ...seven].sort())]);
    }
  });

  it("why a signal cannot guard it: in an honest crossing a member signals the newcomer before the crossing join reaches it, and the newcomer must still give way", () => {
    for (let draw = 0; draw < 5; draw++) {
      const all = Array.from({ length: MAX_P2P_GROUP_CALL_PEERS + 1 }, key);
      const seven = all.slice(2).sort(), [y, x] = all.slice(0, 2).sort();
      const w = boards([x, y, ...seven]);
      for (const k of seven) { expect(w.board(k).join(k)).toBe(true); w.say(k, "join"); }
      for (let t = 0; t < 4; t++) w.beat();
      // x and y each saw 7 and joined; x's join reaches everyone first, and the 7 signal x before y's join reaches them.
      expect(w.board(y).join(y)).toBe(true);
      expect(w.board(x).join(x)).toBe(true);
      w.say(x, "join");
      w.connect();
      w.say(y, "join");
      expect(w.board(x).joined).toBe(false);
      for (let t = 0; t < 4; t++) w.beat();
      expect([...w.calls()]).toEqual([JSON.stringify([y, ...seven].sort())]);
      expect(w.call(x)).toEqual([y, ...seven].sort());
    }
  });
});

/**
 * x sorts first and joins a call of 8 it heard only 7 of: n, the real 8th, has not reached it yet, and every one of the
 * 8 refuses x. m, a member out of the call whose key also sorts after x's, says a made-up session to x alone just before
 * n's first heartbeat reaches it. `lie` says m's next presence to x alone, of the made-up session it is on.
 */
function liarAndEighth(draw: number) {
  const [x, ...rest] = Array.from({ length: MAX_P2P_GROUP_CALL_PEERS + 2 }, key).sort();
  const m = rest.splice(draw % rest.length, 1)[0]!;
  const n = rest[(draw * 3) % rest.length]!;
  const eight = [...rest].sort(), seven = eight.filter((k) => k !== n);
  const w = boards([x, ...eight, m]);
  w.cutOff((from, to) => from === n && to === x);
  for (const k of eight) { expect(w.board(k).join(k)).toBe(true); w.say(k, "join"); }
  for (let t = 0; t < 4; t++) w.beat();
  expect(w.call(x)).toEqual(seven);
  expect(w.board(x).join(x)).toBe(true);
  const refused = w.say(x, "join");
  for (const k of eight) expect(refused.get(k)).toBe("full");
  let seq = 1, session = 0;
  const lie = (action: P2PCallPresence["action"], another = false) => w.board(x).receive(m, presence(action, seq++, `made-up-${another ? ++session : session}`));
  // t = 0.5 s: m's first lie starts x's wait. t = 0.6 s: n's first heartbeat reaches x, refused and kept as well.
  w.tick(500);
  expect(lie("heartbeat")).toBe("full");
  w.tick(100);
  w.cutOff(() => false);
  expect(w.say(n, "heartbeat").get(x)).toBe("full");
  // None of the 8 has x in the call: no signal reaches it.
  w.connect();
  expect(w.board(x).joined).toBe(true);
  return { w, x, m, n, eight, seven, lie };
}

describe("GroupCallP2PBoard: no ninth ends the wait or starts it again", () => {
  it.each(["leave", "another session"] as const)("a liar that says %s just before the wait ends: x still gives its place to the real 8th, and every board lists the same 8", (end) => {
    for (let draw = 0; draw < 8; draw++) {
      const { w, x, m, n, eight, lie } = liarAndEighth(draw);
      // t = 10.499 s, 1 ms before the wait that started at 0.5 s ends.
      w.tick(P2P_CALL_YIELD_WAIT_MS - 101);
      expect(end === "leave" ? lie("leave") : lie("heartbeat", true)).toBe(end === "leave" ? "ok" : "full");
      expect(w.board(x).joined).toBe(true);
      // t = 10.55 s: the next frame x takes ends the wait, n's heartbeat or m's next made-up session alike, and the
      // place goes to n, the one still heard that x heard first.
      w.tick(51);
      expect(end === "leave" ? w.say(n, "heartbeat").get(x) : lie("heartbeat", true)).toBe("ok");
      expect(w.board(x).joined).toBe(false);
      expect(w.call(x)).toEqual(eight);
      // A minute on: m keeps making up sessions for x alone, refused on its board of 8.
      for (let t = 0; t < 6; t++) {
        if (end !== "leave") expect(lie("heartbeat", true)).toBe("full");
        w.beat();
        w.connect();
      }
      expect(w.board(x).joined).toBe(false);
      expect(w.call(x)).toEqual(eight);
      expect(w.call(x)).not.toContain(m);
      expect([...w.calls()]).toEqual([JSON.stringify(eight)]);
    }
  });

  it("a limit, pinned: a liar that keeps saying the made-up session x heard before the real 8th's has x's place on x's board while the lies last", () => {
    // WISP 603 § The call, "Size", third limit: x really is the ninth and gives way, as every other board has it, but
    // nothing tells it which of the two it kept is the real 8th. It lists the first it heard until that one goes quiet.
    for (let draw = 0; draw < 4; draw++) {
      const { w, x, m, eight, seven, lie } = liarAndEighth(draw);
      w.tick(P2P_CALL_YIELD_WAIT_MS);
      expect(lie("heartbeat")).toBe("ok");
      expect(w.board(x).joined).toBe(false);
      for (let t = 0; t < 3; t++) {
        w.beat();
        w.connect();
        expect(lie("heartbeat")).toBe("ok");
        expect(w.call(x)).toEqual([...seven, m].sort());
        expect(w.board(x).join(x)).toBe(false);
      }
      expect([...w.calls()]).toEqual([JSON.stringify(eight)]);
      // m goes quiet: 30 s on, x lists the real 8th.
      for (let t = 0; t < 4; t++) { w.beat(); w.connect(); }
      expect(w.call(x)).toEqual(eight);
      expect([...w.calls()]).toEqual([JSON.stringify(eight)]);
    }
  });

  it("drops the wait when the call has room again before it ends: the ninth comes in, x keeps its place, and every board lists the same 8", () => {
    for (let draw = 0; draw < 7; draw++) {
      const { w, x, m, n, seven } = liarAndEighth(draw);
      // One of the 7 leaves before x's wait ends: x is no longer a ninth anywhere, and m's made-up session does not
      // take n's place later either.
      const s = seven[draw];
      w.board(s).leave();
      w.say(s, "leave");
      w.tick(P2P_CALL_YIELD_WAIT_MS);
      for (let t = 0; t < 4; t++) { w.beat(); w.connect(); }
      const after = [x, n, ...seven.filter((k) => k !== s)].sort();
      expect(w.board(x).joined).toBe(true);
      expect(w.call(x)).not.toContain(m);
      expect([...w.calls()]).toEqual([JSON.stringify(after)]);
    }
  });

  it("evicting a crossing joiner forgets its earlier place so a surviving member waiting on media does not yield to its in-flight heartbeat", () => {
    let now = 1_000_000;
    const b = new GroupCallP2PBoard(() => now);
    const [a, me, c, ...six] = Array.from({ length: 9 }, key).sort();
    for (const k of six) expect(b.receive(k, presence("join", 1, `s-${k.slice(0, 8)}`)) ).toBe("ok");
    now += P2P_CALL_CROSSING_MS + 1_000;
    for (const k of six) expect(b.receive(k, presence("heartbeat", 2, `s-${k.slice(0, 8)}`)) ).toBe("ok");

    // me sees c join (7 in call), then me joins (8 in call, microphone prompt still open so held === false),
    // then crossing joiner a arrives and evicts c (a < me < c).
    expect(b.receive(c, presence("join", 1, "session-c"))).toBe("ok");
    now += 500;
    expect(b.join(me)).toBe(true);
    now += 500;
    expect(b.receive(a, presence("join", 1, "session-a"))).toBe("ok");
    expect(b.participants().map((p) => p.member)).not.toContain(c);

    // c's in-flight heartbeat from before c heard a's join arrives: refused as full, and must not arm a yield wait on me.
    now += 100;
    expect(b.receive(c, presence("heartbeat", 2, "session-c"))).toBe("full");
    now += P2P_CALL_YIELD_WAIT_MS + 500;
    expect(b.receive(six[0], presence("heartbeat", 3, `s-${six[0].slice(0, 8)}`))).toBe("ok");
    expect(b.joined).toBe(true);
    expect(b.participants().map((p) => p.member).sort()).toEqual([a, ...six].sort());
  });

  it("keeps expiry, crossing windows and participant join order intact when the device clock steps backward", () => {
    let now = 5_000_000;
    const b = new GroupCallP2PBoard(() => now);
    const [late, ...eight] = Array.from({ length: 9 }, key).sort();
    // All 8 settled members (sorting after `late`) have been in the call past the crossing window.
    const [me, ...seven] = eight;
    for (const k of seven) {
      expect(b.receive(k, presence("join", 1, `s-${k.slice(0, 8)}`))).toBe("ok");
      now += 100;
    }
    expect(b.join(me)).toBe(true);
    const orderBefore = b.participants().map((p) => p.member);
    now += P2P_CALL_CROSSING_MS + 5_000;
    for (const k of seven) expect(b.receive(k, presence("heartbeat", 2, `s-${k.slice(0, 8)}`))).toBe("ok");

    // Device clock steps back by an hour (NTP): settled members must NOT become crossing joins again,
    // and a silent peer still expires after P2P_CALL_TTL_MS instead of an hour.
    now -= 60 * 60_000;
    expect(b.receive(late, presence("join", 1, "session-late"))).toBe("full");
    expect(b.joined).toBe(true);
    expect(b.participants().map((p) => p.member)).toEqual(orderBefore);

    // Keep 6 peers alive for 20 s + 11 s while seven[0] goes silent: seven[0] expires on time.
    now += 20_000;
    for (const k of seven.slice(1)) expect(b.receive(k, presence("heartbeat", 3, `s-${k.slice(0, 8)}`))).toBe("ok");
    now += 11_000;
    expect(b.expire()).toBe(true);
    expect(b.participants().map((p) => p.member)).toEqual(orderBefore.slice(1));
  });

  it("joinsHeard: an evicted crossing loser that comes back by heartbeat is not a crossing join again", () => {
    const s = (k: string) => `s-${k.slice(0, 8)}`;
    let now = 1_000_000;
    const b = new GroupCallP2PBoard(() => now);
    const [a, me, z, c, ...six] = Array.from({ length: 10 }, key).sort();
    for (const k of six) b.receive(k, presence("join", 1, s(k)));
    now += P2P_CALL_CROSSING_MS + 1_000;
    for (const k of six) b.receive(k, presence("heartbeat", 2, s(k)));
    expect(b.receive(c, presence("join", 1, s(c)))).toBe("ok");
    now += 500;
    expect(b.join(me)).toBe(true);
    now += 500;
    expect(b.receive(a, presence("join", 1, s(a)))).toBe("ok");
    expect(b.participants().map((p) => p.member)).not.toContain(c);
    now += 100;
    expect(b.receive(six[0], presence("leave", 3, s(six[0])))).toBe("ok");
    expect(b.receive(c, presence("heartbeat", 2, s(c)))).toBe("ok");
    now += 100;
    expect(b.receive(z, presence("join", 1, s(z)))).toBe("full");
    expect(b.participants().map((p) => p.member)).toContain(c);
  });

  it("bucket: a member that spent its burst refills after a backward step", () => {
    const HOUR = 60 * 60_000;
    let now = 5_000_000;
    const b = new GroupCallP2PBoard(() => now);
    const m = key();
    for (let i = 1; i <= P2P_CALL_RATE_BURST; i++) expect(b.receive(m, presence(i === 1 ? "join" : "heartbeat", i, "x"))).toBe("ok");
    expect(b.receive(m, presence("heartbeat", 100, "x"))).toBe("limited");
    now -= HOUR;
    b.expire();
    now += 2_000;
    expect(b.receive(m, presence("heartbeat", 101, "x"))).toBe("ok");
  });

  it("firstIn: a member this app had in the call before a backward step still counts as ahead", () => {
    const s = (k: string) => `s-${k.slice(0, 8)}`;
    const HOUR = 60 * 60_000;
    let now = 5_000_000;
    const b = new GroupCallP2PBoard(() => now);
    const keys = Array.from({ length: 9 }, key).sort();
    const [g, f, me, ...six] = keys;
    b.receive(f, presence("join", 1, s(f)));
    for (const k of six) b.receive(k, presence("join", 1, s(k)));
    now += P2P_CALL_CROSSING_MS + 1_000;
    for (const k of six) b.receive(k, presence("heartbeat", 2, s(k)));
    expect(b.participants().map((p) => p.member)).not.toContain(f);
    now -= HOUR;
    expect(b.join(me, "heartbeat")).toBe(true);
    expect(b.receive(g, presence("join", 1, s(g)))).toBe("ok");
    expect(b.receive(f, presence("heartbeat", 2, s(f)))).toBe("full");
    now += P2P_CALL_YIELD_WAIT_MS + 500;
    expect(b.receive(f, presence("heartbeat", 3, s(f)))).toBe("ok");
    expect(b.joined).toBe(false);
  });

  it("ahead: the ninth heard first before a backward step gets the place", () => {
    const s = (k: string) => `s-${k.slice(0, 8)}`;
    const HOUR = 60 * 60_000;
    let now = 5_000_000;
    const b = new GroupCallP2PBoard(() => now);
    const [me, x, y, ...seven] = Array.from({ length: 10 }, key);
    for (const k of seven) b.receive(k, presence("join", 1, s(k)));
    now += P2P_CALL_CROSSING_MS + 1_000;
    for (const k of seven) b.receive(k, presence("heartbeat", 2, s(k)));
    expect(b.join(me, "heartbeat")).toBe(true);
    expect(b.receive(x, presence("heartbeat", 1, s(x)))).toBe("full");
    now -= HOUR;
    b.expire();
    now += 1_000;
    expect(b.receive(y, presence("heartbeat", 1, s(y)))).toBe("full");
    now += P2P_CALL_YIELD_WAIT_MS;
    b.receive(x, presence("heartbeat", 2, s(x)));
    expect(b.joined).toBe(false);
    expect(b.participants().map((p) => p.member)).toContain(x);
    expect(b.participants().map((p) => p.member)).not.toContain(y);
  });

  it("waitSince: the yield wait still ends 10 s on after a backward step", () => {
    const s = (k: string) => `s-${k.slice(0, 8)}`;
    const HOUR = 60 * 60_000;
    let now = 5_000_000;
    const b = new GroupCallP2PBoard(() => now);
    const [me, x, ...seven] = Array.from({ length: 9 }, key);
    for (const k of seven) b.receive(k, presence("join", 1, s(k)));
    now += P2P_CALL_CROSSING_MS + 1_000;
    for (const k of seven) b.receive(k, presence("heartbeat", 2, s(k)));
    expect(b.join(me, "heartbeat")).toBe(true);
    expect(b.receive(x, presence("heartbeat", 1, s(x)))).toBe("full");
    now -= HOUR;
    b.expire();
    now += P2P_CALL_YIELD_WAIT_MS + 500;
    expect(b.receive(x, presence("heartbeat", 2, s(x)))).toBe("ok");
    expect(b.joined).toBe(false);
  });
});
