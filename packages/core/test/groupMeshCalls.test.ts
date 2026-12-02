// covers: groups.protocol.call-p2p
import { describe, expect, it } from "vitest";
import { randomBytes, toBase64Url } from "../src/bytes";
import { identityFromSeed } from "../src/identity";
import {
  GROUP_CALL_P2P_FRAME, GroupCallP2PBoard, MAX_P2P_CALL_BOX, MAX_P2P_CALL_CANDIDATES, MAX_P2P_CALL_SDP, MAX_P2P_GROUP_CALL_PEERS, P2P_CALL_CROSSING_MS, P2P_CALL_HEARTBEAT_MS,
  P2P_CALL_RATE_BURST, P2P_CALL_RATE_PER_S, P2P_CALL_TTL_MS, groupCallP2PEpoch, isP2PCallOfferer, openGroupCallP2P, parseGroupCallP2PMessage, sealGroupCallP2P,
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
