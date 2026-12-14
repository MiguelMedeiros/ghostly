// covers: calls.group.p2p, groups.community.send
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createIdentity, identityFromSeedB64 } from "../src/identity";
vi.mock("../src/identity", async importOriginal => (await import("./support/verifyOnce")).verifyOnce(await importOriginal()));
import {
  CommunitySession, communitySeqAtLoad,
  type CommunityFrame, type CommunityMessageFrame, type CommunitySeq, type CommunitySessionHooks, type CommunityState,
} from "../src/groupCommunity";
import { P2P_CALL_SKEW_MS, P2P_CALL_TTL_MS, communityCallFrameFresh } from "../src/groupMeshCalls";

/*
 * In a community with no call node a call's presence (every 10 s) and its signals go as fleeting frames (WISP 603).
 * Each saved the whole state before it went, so its number was never sealed twice: the chain and the store, up to
 * ~0.9 MB at 1,900 commits, written every 10 s by everyone in the call. A fleeting frame changes nothing else that is
 * kept, so its counter alone is saved now (`saveSeq`), and raised again when the app opens (`communitySeqAtLoad`).
 */

const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
const CALL = "call-test";
const fleeting = (frame: Record<string, unknown>) => frame.t === CALL;

/** What a member's app keeps on disk: its state as last saved whole, and its counter as last saved alone. */
interface Disk { state?: CommunityState; counter?: CommunitySeq; saves: number; bytes: number; counters: number; counterBytes: number; order: string[] }

interface Member { name: string; session: CommunitySession; disk: Disk; texts: string[]; calls: number[]; callsAt: number[]; sent: CommunityMessageFrame[] }

class Net {
  readonly members = new Map<string, Member>();
  private pending: Promise<unknown>[] = [];

  private hooks(member: Member): CommunitySessionHooks {
    const deliver = (to: Member | undefined, frame: CommunityFrame) => {
      if (!to || to === member || !this.members.has(to.name)) return false;
      this.pending.push(to.session.handle(member.session.myKey, clone(frame)));
      return true;
    };
    const disk = member.disk;
    return {
      save: async state => { disk.state = clone(state); disk.saves++; disk.bytes += JSON.stringify(state).length; disk.order.push(`whole ${state.seqH.slice(0, 8)} ${state.seq}`); },
      saveSeq: async counter => { disk.counter = clone(counter); disk.counters++; disk.counterBytes += JSON.stringify(counter).length; disk.order.push(`counter ${counter.seqH.slice(0, 8)} ${counter.seq}`); },
      broadcast: frame => {
        if (frame.t === "group-msg") member.sent.push(clone(frame as CommunityMessageFrame));
        disk.order.push("broadcast");
        return [...this.members.values()].filter(m => deliver(m, frame)).length;
      },
      direct: (to, frame) => deliver(this.byKey(to), frame),
      addressed: (to, frame) => { deliver(this.byKey(to), frame); },
      message: m => { member.texts.push(m.text); },
      changed: () => {},
      app: m => { if (m.frame.t === CALL) { member.calls.push(m.frame.i as number); member.callsAt.push(m.timestamp); } },
      fleeting,
    };
  }
  byKey(key: string): Member | undefined { for (const m of this.members.values()) if (m.session.myKey === key) return m; return undefined; }
  add(name: string, state: CommunityState, disk: Disk = { saves: 0, bytes: 0, counters: 0, counterBytes: 0, order: [] }): Member {
    const member: Member = { name, session: null as unknown as CommunitySession, disk, texts: [], calls: [], callsAt: [], sent: [] };
    this.members.set(name, member);
    member.session = new CommunitySession(state, this.hooks(member));
    return member;
  }
  create(name: string): Member { return this.add(name, CommunitySession.create("Ghosts")); }
  async admit(by: Member, name: string): Promise<Member> {
    const seedB64 = createIdentity().seedB64;
    const frames = await by.session.admit(identityFromSeedB64(seedB64).pubKeyZ32);
    await this.settle();
    const joined = CommunitySession.join({ g: by.session.id, host: by.session.entryKey }, clone(frames.slice(0, -1)), clone(frames[frames.length - 1]), seedB64);
    if ("error" in joined) throw new Error(joined.error);
    return this.add(name, joined.state);
  }
  /**
   * `member`'s app is killed (nothing else is written) and opens again on what it saved: its state as last saved whole,
   * with its counter raised to the one saved alone since (`counter`: false reads the state alone, as a store without
   * the counter's row would).
   */
  reopen(member: Member, counter = true): Member {
    this.members.delete(member.name);
    const state = clone(member.disk.state!);
    const disk = { ...member.disk, order: [] };
    const back = this.add(member.name, counter ? communitySeqAtLoad(state, member.disk.counter) : state, disk);
    back.sent = member.sent;
    return back;
  }
  async settle(): Promise<void> {
    for (let i = 0; i < 400; i++) { const batch = this.pending.splice(0); if (!batch.length) break; await Promise.all(batch); }
  }
}

const call = async (m: Member, i: number, at: number) => {
  const sent = await m.session.sendApp({ t: CALL, i }, m.name, at);
  if ("error" in sent) throw new Error(sent.error);
};
const text = async (m: Member, line: string, at: number) => {
  const sent = await m.session.sendText(line, m.name, at);
  if ("error" in sent) throw new Error(sent.error);
};

/** Whether `of`'s numbers under each commit, as `at` saw them, have no hole below the highest. */
function noGaps(at: Member, of: Member): boolean {
  const entries = Object.values(at.session.state.seen[of.session.myKey] ?? {});
  return entries.length > 0 && entries.every(entry => {
    const got = new Set([...entry.window, entry.high]);
    for (let n = 0; n <= entry.high; n++) if (!got.has(n)) return false;
    return !entry.gap;
  });
}

describe("a community's fleeting frames (a call's presence and signals) save the counter alone", { timeout: 120_000 }, () => {
  // The saves a session makes within a second (`persistSoon`) wait: only the ones it makes at once are written here.
  beforeEach(() => { vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }); });
  afterEach(() => { vi.useRealTimers(); });

  it("100 heartbeats write the whole state at most once (the first under this commit in this run), and 100 counters of a few bytes", async () => {
    const net = new Net();
    const alice = net.create("Alice");
    const bob = await net.admit(alice, "Bob");
    await net.settle();
    Object.assign(alice.disk, { saves: 0, bytes: 0, counters: 0, counterBytes: 0, order: [] });
    for (let i = 0; i < 100; i++) await call(alice, i, 10_000 + i);
    await net.settle();
    expect(bob.calls).toEqual(Array.from({ length: 100 }, (_, i) => i));
    expect(alice.disk.saves).toBeLessThanOrEqual(1);
    expect(alice.disk.saves + alice.disk.counters).toBe(100);
    expect(alice.disk.counterBytes / alice.disk.counters).toBeLessThan(128);
    // Each counter is written before its frame goes.
    const order = alice.disk.order.filter(line => line === "broadcast" || line.startsWith("counter") || line.startsWith("whole"));
    for (let i = 0; i < order.length; i += 2) expect(order[i + 1]).toBe("broadcast");
    // Texts still save the whole state each.
    const before = alice.disk.saves;
    await text(alice, "after the call", 20_000);
    expect(alice.disk.saves).toBeGreaterThan(before);
  });

  it("an app killed after fleeting frames sends its next text above every number it spent, and the members show it with no gap", async () => {
    const net = new Net();
    const alice = net.create("Alice");
    const bob = await net.admit(alice, "Bob");
    await net.settle();
    for (let i = 0; i < 3; i++) await text(alice, `line ${i}`, 1_000 + i);
    for (let i = 0; i < 20; i++) await call(alice, i, 2_000 + i);
    await net.settle();
    const spent = alice.sent.map(f => f.n);
    // What the record holds is behind: the call's frames saved the counter alone.
    expect(alice.disk.state!.seq).toBeLessThan(Math.max(...spent) + 1);

    const back = net.reopen(alice);
    await text(back, "after the kill", 3_000);
    await net.settle();
    const last = back.sent.at(-1)!;
    expect(last.n).toBe(Math.max(...spent) + 1);
    expect(bob.texts).toEqual(["line 0", "line 1", "line 2", "after the kill"]);
    expect(noGaps(bob, back)).toBe(true);
    // And its next call frame goes on from there.
    await call(back, 20, 3_001);
    await net.settle();
    expect(back.sent.at(-1)!.n).toBe(last.n + 1);
    expect(bob.calls.at(-1)).toBe(20);
  });

  it("without the counter's row the text after the kill would reuse a number the call spent, and be dropped as seen", async () => {
    const net = new Net();
    const alice = net.create("Alice");
    const bob = await net.admit(alice, "Bob");
    await net.settle();
    await text(alice, "line 0", 1_000);
    for (let i = 0; i < 5; i++) await call(alice, i, 2_000 + i);
    await net.settle();
    const back = net.reopen(alice, false);
    await text(back, "after the kill", 3_000);
    await net.settle();
    expect(bob.texts).toEqual(["line 0"]);
  });

  it("the first fleeting frame under a commit taken in the last second (not yet saved whole) saves the whole state, so the counter's commit is the record's", async () => {
    const net = new Net();
    const alice = net.create("Alice");
    const bob = await net.admit(alice, "Bob");
    await net.settle();
    await text(bob, "hello", 1_000);
    await net.settle();
    for (let i = 0; i < 3; i++) await call(bob, i, 1_100 + i);
    // Alice lets Carol in: Bob takes the commit and saves it within a second (`persistSoon`), not at once.
    bob.disk.order.length = 0;
    await net.admit(alice, "Carol");
    await net.settle();
    expect(bob.session.topHash).toBe(alice.session.topHash);
    expect(bob.disk.order.some(line => line.startsWith("whole"))).toBe(false);
    for (let i = 3; i < 8; i++) await call(bob, i, 2_000 + i);
    const head = bob.session.topHash.slice(0, 8);
    // The first under the new commit: the whole state, then the frame; the rest: the counter alone.
    expect(bob.disk.order[0]).toBe(`whole ${head} 1`);
    expect(bob.disk.order[1]).toBe("broadcast");
    expect(bob.disk.order.slice(2).filter(line => line !== "broadcast")).toEqual([2, 3, 4, 5].map(n => `counter ${head} ${n}`));
    await net.settle();

    // Killed now: the state on disk holds the new commit, and the counter goes with it.
    const back = net.reopen(bob);
    expect(back.session.state.seqH).toBe(back.session.topHash);
    await text(back, "after the kill", 3_000);
    await net.settle();
    const underHead = back.sent.filter(f => f.h === back.sent.at(-1)!.h).map(f => f.n);
    expect(underHead).toEqual([0, 1, 2, 3, 4, 5]);
    expect(alice.texts.at(-1)).toBe("after the kill");
    expect(noGaps(alice, back)).toBe(true);
  });

  it("a counter under another commit, or below the state's, is not taken", () => {
    const state = { seq: 7, seqH: "aa" } as CommunityState;
    expect(communitySeqAtLoad(clone(state), { seq: 30, seqH: "bb" }).seq).toBe(7);
    expect(communitySeqAtLoad(clone(state), { seq: 3, seqH: "aa" }).seq).toBe(7);
    expect(communitySeqAtLoad(clone(state), undefined).seq).toBe(7);
    expect(communitySeqAtLoad(clone(state), { seq: 12, seqH: "aa" }).seq).toBe(12);
  });
});

/*
 * Hearing a call's frame saves nothing, so a member that restarts takes again every one it heard since its last whole
 * save, and one away when it was said never had it: another member who kept one could hand it to them and show its
 * author in the call. The app gets the time its author signed, and judges the frame by it (`communityCallFrameFresh`).
 */
describe("a community's call frame handed again after a restart", { timeout: 120_000 }, () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }); });
  afterEach(() => { vi.useRealTimers(); });

  const T = Date.UTC(2026, 11, 3, 12);

  it("reaches the app with its author's signed time, which a relayer cannot change, and is too old there for the call", async () => {
    const net = new Net();
    const alice = net.create("Alice");
    const bob = await net.admit(alice, "Bob");
    const carol = await net.admit(alice, "Carol");
    await net.settle();
    // Bob's saves within a second are timers the clock never moves: nothing is saved whole after the call's frames.
    vi.runOnlyPendingTimers();
    await net.settle();
    const saves = bob.disk.saves;
    await call(alice, 6, T);
    await call(alice, 7, T + 10_000);
    await net.settle();
    expect(bob.calls).toEqual([6, 7]);
    expect(bob.callsAt).toEqual([T, T + 10_000]);
    expect(bob.disk.saves).toBe(saves);
    const seven = alice.sent.at(-1)!;

    // Carol hands Bob frame 7 again: a duplicate while he runs.
    await bob.session.handle(carol.session.myKey, clone(seven));
    expect(bob.calls).toEqual([6, 7]);

    // Bob's app opens again on what it saved: the frame is new to him.
    const bob2 = net.reopen(bob);
    // A copy whose time Carol moved to now is not his: its signature no longer holds.
    expect(await bob2.session.handle(carol.session.myKey, { ...clone(seven), ts: T + 5 * 60_000 })).toBe(false);
    expect(bob2.calls).toEqual([]);
    // As Alice signed it, it comes with her time: five minutes on, past the call's quiet window and the clocks' allowance.
    await bob2.session.handle(carol.session.myKey, clone(seven));
    expect(bob2.callsAt).toEqual([T + 10_000]);
    expect(communityCallFrameFresh(bob2.callsAt[0], T + 5 * 60_000)).toBe(false);
    expect(communityCallFrameFresh(bob2.callsAt[0], T + 10_000 + 20_000)).toBe(true);
  });

  it("is taken within the quiet window and the clocks' allowance of its signed time, either way, and not past them", () => {
    const window = P2P_CALL_TTL_MS + P2P_CALL_SKEW_MS;
    expect(P2P_CALL_SKEW_MS).toBe(60_000);
    // Said now, or passed on late by a hub while its call may still be on.
    expect(communityCallFrameFresh(T, T)).toBe(true);
    expect(communityCallFrameFresh(T, T + 40_000)).toBe(true);
    expect(communityCallFrameFresh(T, T + window)).toBe(true);
    // Older: a frame kept and handed again.
    expect(communityCallFrameFresh(T, T + window + 1)).toBe(false);
    // Ahead: a clock a minute fast is taken, a time further on is not (it would keep the frame fresh longer).
    expect(communityCallFrameFresh(T + P2P_CALL_SKEW_MS, T)).toBe(true);
    expect(communityCallFrameFresh(T + P2P_CALL_SKEW_MS + 1, T)).toBe(false);
    expect(communityCallFrameFresh(Number.NaN, T)).toBe(false);
  });
});
