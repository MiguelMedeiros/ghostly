// covers: calls.group.p2p, groups.community.send
import { describe, expect, it, vi } from "vitest";
import { createIdentity, identityFromSeedB64 } from "../src/identity";
vi.mock("../src/identity", async importOriginal => (await import("./support/verifyOnce")).verifyOnce(await importOriginal()));
import { COMMUNITY_LIMITS, CommunitySession, type CommunityFrame, type CommunitySessionHooks, type CommunityState } from "../src/groupCommunity";

/*
 * Each member takes another's frames at that author's pace: past it, a frame is neither kept nor passed on, and the
 * author's frames after it under the same commit wait for it to come again in a catch-up (`MessagePace`). A call's
 * presence and signals (WISP 603) are fleeting: never kept, so never caught up. One the pace refused held every frame
 * of its author after it (the call's heartbeats, its signals, its texts) for two minutes: the author dropped out of the
 * call on that member, and on every member behind it when it was a hub.
 */

const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
const CALL = "call-test";

interface Member { name: string; session: CommunitySession; calls: number[]; texts: string[]; got: CommunityFrame[] }

class Net {
  readonly members = new Map<string, Member>();
  now = 1_000_000;
  private pending: Promise<unknown>[] = [];

  private hooks(member: Member): CommunitySessionHooks {
    const deliver = (to: Member | undefined, frame: CommunityFrame) => {
      if (!to || to === member) return false;
      to.got.push(clone(frame));
      this.pending.push(to.session.handle(member.session.myKey, clone(frame)));
      return true;
    };
    return {
      save: async () => {},
      broadcast: frame => [...this.members.values()].filter(m => deliver(m, frame)).length,
      direct: (to, frame) => deliver(this.byKey(to), frame),
      addressed: (to, frame) => { deliver(this.byKey(to), frame); },
      message: m => { member.texts.push(m.text); },
      changed: () => {},
      app: m => { if (m.frame.t === CALL) member.calls.push(m.frame.i as number); },
      fleeting: frame => frame.t === CALL,
      clock: () => this.now,
    };
  }
  byKey(key: string): Member | undefined { for (const m of this.members.values()) if (m.session.myKey === key) return m; return undefined; }
  add(name: string, state: CommunityState): Member {
    const member: Member = { name, session: null as unknown as CommunitySession, calls: [], texts: [], got: [] };
    this.members.set(name, member);
    member.session = new CommunitySession(state, this.hooks(member));
    return member;
  }
  async admit(by: Member, name: string): Promise<Member> {
    const seedB64 = createIdentity().seedB64;
    const frames = await by.session.admit(identityFromSeedB64(seedB64).pubKeyZ32);
    await this.settle();
    const joined = CommunitySession.join({ g: by.session.id, host: by.session.entryKey }, clone(frames.slice(0, -1)), clone(frames[frames.length - 1]), seedB64);
    if ("error" in joined) throw new Error(joined.error);
    return this.add(name, joined.state);
  }
  async settle(): Promise<void> {
    for (let i = 0; i < 400; i++) { const batch = this.pending.splice(0); if (!batch.length) break; await Promise.all(batch); }
  }
}

/** What Bob takes of one author at once (`MESSAGE_BURST.bytes`). */
const BUDGET = 1024 * 1024 + 8 * 16 * 1024 * 2;
const clen = (f: CommunityFrame | undefined) => (f as unknown as { c: string }).c.length;

const call = async (net: Net, m: Member, i: number, pad = 0) => {
  const sent = await m.session.sendApp({ t: CALL, i, ...(pad ? { sdp: "x".repeat(pad) } : {}) }, m.name, net.now);
  if ("error" in sent) throw new Error(sent.error);
};

/** `of`'s pace on `on`, as the session keeps it. */
type Pace = {
  take(key: string, n: number, bytes: number, now: number, had: (n: number) => boolean): boolean;
  letGo(key: string, n: number, had: (n: number) => boolean): void;
  gone: Map<string, [number, number][]>;
  held: Map<string, { low: number }>;
};
const paceOf = (on: Member, of: Member) => (on.session as unknown as { messagePace: Map<string, Pace> }).messagePace.get(of.session.myKey)!;

describe("a call's frame the author's pace refuses", { timeout: 120_000 }, () => {
  it("holds none of the author's frames after it: its next heartbeat, once the pace allows, is taken", async () => {
    const net = new Net();
    const alice = net.add("Alice", CommunitySession.create("Ghosts"));
    const bob = await net.admit(alice, "Bob");
    await net.settle();

    // A burst of large signals (SDPs near a text's 16 KiB) past what Bob takes of Alice at once.
    for (let i = 0; i < 80; i++) await call(net, alice, i, 14_000);
    await net.settle();
    const taken = bob.calls.length;
    expect(taken).toBeLessThan(80);

    // Half a minute later the pace has room again: Alice's heartbeat is heard (a call drops a member after 30 s quiet).
    net.now += 25_000;
    await call(net, alice, 100);
    await net.settle();
    expect(bob.calls.at(-1)).toBe(100);
    // And her text, too.
    const sent = await alice.session.sendText("still here", "Alice", net.now);
    if ("error" in sent) throw new Error(sent.error);
    await net.settle();
    expect(bob.texts).toEqual(["still here"]);
  });

  it("a text it refuses still holds the author's frames after it, until it comes again in a catch-up", async () => {
    const net = new Net();
    const alice = net.add("Alice", CommunitySession.create("Ghosts"));
    const bob = await net.admit(alice, "Bob");
    await net.settle();

    for (let i = 0; i < 80; i++) {
      const sent = await alice.session.sendText(`${i} ${"x".repeat(14_000)}`, "Alice", net.now);
      if ("error" in sent) throw new Error(sent.error);
    }
    await net.settle();
    const taken = bob.texts.length;
    expect(taken).toBeLessThan(80);

    net.now += 25_000;
    await call(net, alice, 100);
    await net.settle();
    expect(bob.calls).toEqual([]);
    expect(bob.texts).toHaveLength(taken);
  });

  it("once the texts it held come again in a catch-up, the call's frames it held meanwhile hold nothing", async () => {
    const net = new Net();
    const alice = net.add("Alice", CommunitySession.create("Ghosts"));
    const bob = await net.admit(alice, "Bob");
    await net.settle();

    for (let i = 0; i < 80; i++) {
      const sent = await alice.session.sendText(`${i} ${"x".repeat(14_000)}`, "Alice", net.now);
      if ("error" in sent) throw new Error(sent.error);
    }
    await net.settle();
    expect(bob.texts.length).toBeLessThan(80);

    // Her heartbeat waits behind the texts not taken yet; it never comes again.
    net.now += 25_000;
    await call(net, alice, 100);
    await net.settle();
    expect(bob.calls).toEqual([]);

    // The next catch-up brings the texts.
    bob.session.catchUp(alice.session.myKey);
    await net.settle();
    expect(bob.texts).toHaveLength(80);

    // Her next heartbeat is heard: the one Bob refused holds nothing after it.
    net.now += 1_000;
    await call(net, alice, 101);
    await net.settle();
    expect(bob.calls).toEqual([101]);
  });

  it("more of them than a catch-up replays, let go under one hold, hold nothing once the texts come again", async () => {
    const net = new Net();
    const alice = net.add("Alice", CommunitySession.create("Ghosts"));
    const bob = await net.admit(alice, "Bob");
    await net.settle();

    for (let i = 0; i < 80; i++) {
      const sent = await alice.session.sendText(`${i} ${"x".repeat(14_000)}`, "Alice", net.now);
      if ("error" in sent) throw new Error(sent.error);
    }
    await net.settle();
    expect(bob.texts.length).toBeLessThan(80);

    // 300 small signals behind the texts not taken: all refused under that one hold, and let go.
    net.now += 25_000;
    for (let i = 0; i < 300; i++) await call(net, alice, i);
    await net.settle();
    expect(bob.calls).toEqual([]);

    bob.session.catchUp(alice.session.myKey);
    await net.settle();
    expect(bob.texts).toHaveLength(80);

    net.now += 1_000;
    await call(net, alice, 1_000);
    await net.settle();
    expect(bob.calls).toEqual([1_000]);
  });

  it("one of the author's frames late from another member, refused below the hold, holds nothing after the catch-up", async () => {
    const net = new Net();
    const alice = net.add("Alice", CommunitySession.create("Ghosts"));
    const bob = await net.admit(alice, "Bob");
    await net.settle();
    const carol = await net.admit(alice, "Carol");
    await net.settle();

    // A large signal of Alice's reaches Carol, not Bob (his edge to Alice was down for it).
    net.members.delete("Bob");
    await call(net, alice, 1, 14_000);
    await net.settle();
    net.members.set("Bob", bob);
    const late = carol.got.filter(f => f.t === "group-msg").at(-1)!;

    // Bob takes the text after it, then holds Alice's burst past his pace.
    const first = await alice.session.sendText("first", "Alice", net.now);
    if ("error" in first) throw new Error(first.error);
    for (let i = 0; i < 80; i++) {
      const sent = await alice.session.sendText(`${i} ${"x".repeat(14_000)}`, "Alice", net.now);
      if ("error" in sent) throw new Error(sent.error);
    }
    await net.settle();
    expect(bob.texts.length).toBeLessThan(81);

    // The signal comes late from Carol, refused: the hold went down to it, under "first" already taken.
    await bob.session.handle(carol.session.myKey, clone(late));
    await net.settle();

    // The catch-up brings every text, and Alice's next heartbeat is heard.
    net.now += 25_000;
    bob.session.catchUp(alice.session.myKey);
    await net.settle();
    expect(bob.texts).toHaveLength(81);
    net.now += 1_000;
    await call(net, alice, 101);
    await net.settle();
    expect(bob.calls).toEqual([101]);
  });

  it("one of the author's signals late from another member, after the pace let others go, holds nothing either", async () => {
    const net = new Net();
    const alice = net.add("Alice", CommunitySession.create("Ghosts"));
    const bob = await net.admit(alice, "Bob");
    await net.settle();
    const carol = await net.admit(alice, "Carol");
    await net.settle();

    // A large signal of Alice's reaches Carol, not Bob.
    net.members.delete("Bob");
    await call(net, alice, 1, 14_000);
    await net.settle();
    net.members.set("Bob", bob);
    const late = carol.got.filter(f => f.t === "group-msg").at(-1)!;

    // A burst of large signals past Bob's pace: those refused are let go, and never come again.
    for (let i = 2; i < 82; i++) await call(net, alice, i, 14_000);
    await net.settle();
    expect(bob.calls.length).toBeLessThan(80);

    // Two minutes later her texts go past his pace too, then the signal comes late from Carol, refused.
    net.now += 120_000;
    for (const line of ["first", ...Array.from({ length: 80 }, (_, i) => `${i} ${"x".repeat(14_000)}`)]) {
      const sent = await alice.session.sendText(line, "Alice", net.now);
      if ("error" in sent) throw new Error(sent.error);
    }
    await net.settle();
    expect(bob.texts.length).toBeLessThan(81);
    await bob.session.handle(carol.session.myKey, clone(late));
    await net.settle();

    // The catch-up brings every text, and Alice's next heartbeat is heard.
    net.now += 25_000;
    bob.session.catchUp(alice.session.myKey);
    await net.settle();
    expect(bob.texts).toHaveLength(81);
    net.now += 1_000;
    await call(net, alice, 101);
    await net.settle();
    expect(bob.calls.at(-1)).toBe(101);
  });

  /** Large signals all taken from Alice by Bob, `used` bytes of her pace gone before, until less than `under` is left. Returns how many. */
  const exhaust = async (net: Net, alice: Member, bob: Member, used: number, under: number): Promise<number> => {
    let remaining = BUDGET - used, i = 0, size: number;
    for (;;) {
      await call(net, alice, 500 + i++, 14_000);
      await net.settle();
      size = clen(bob.got.at(-1));
      remaining -= size;
      if (remaining <= size + 2_000) break;
    }
    await call(net, alice, 500 + i++, 14_000 + Math.floor((remaining - Math.floor(under / 2) - size) * 3 / 4));
    await net.settle();
    remaining -= clen(bob.got.at(-1));
    expect(remaining).toBeGreaterThanOrEqual(0);
    expect(remaining).toBeLessThan(under);
    return i;
  };

  /** Alice's text "late" reaches Carol, not Bob; Bob then takes her "first", and signals until her pace has less left than "late". */
  const lateText = async () => {
    const net = new Net();
    const alice = net.add("Alice", CommunitySession.create("Ghosts"));
    const bob = await net.admit(alice, "Bob");
    await net.settle();
    const carol = await net.admit(alice, "Carol");
    await net.settle();
    net.members.delete("Bob");
    const t1 = await alice.session.sendText("late", "Alice", net.now);
    if ("error" in t1) throw new Error(t1.error);
    await net.settle();
    net.members.set("Bob", bob);
    const late = carol.got.filter(f => f.t === "group-msg").at(-1)!;
    const first = await alice.session.sendText("first", "Alice", net.now);
    if ("error" in first) throw new Error(first.error);
    await net.settle();
    const sent = await exhaust(net, alice, bob, clen(bob.got.at(-1)), clen(late));
    return { net, alice, bob, carol, late, sent };
  };

  /** "late" comes from Carol and is refused, then Alice's "after"; a catch-up brings both, and her next heartbeat is heard. */
  const catchUp = async ({ net, alice, bob, carol, late }: Awaited<ReturnType<typeof lateText>>) => {
    await bob.session.handle(carol.session.myKey, clone(late));
    await net.settle();
    expect(bob.texts).toEqual(["first"]);
    const t2 = await alice.session.sendText("after", "Alice", net.now);
    if ("error" in t2) throw new Error(t2.error);
    await net.settle();
    net.now += 25_000;
    bob.session.catchUp(alice.session.myKey);
    await net.settle();
    expect(bob.texts).toEqual(["first", "late", "after"]);
    net.now += 1_000;
    await call(net, alice, 1001);
    await net.settle();
    expect(bob.calls.at(-1)).toBe(1001);
  };

  it("a text late from another member, refused after a later one was taken, holds nothing after the catch-up", async () => {
    const world = await lateText();
    expect(world.bob.calls).toHaveLength(world.sent);
    await catchUp(world);
  });

  it("signals the pace let go (their hold up and dropped at once) before a late text is refused hold nothing after the catch-up", async () => {
    const world = await lateText();
    // Two more large signals: refused, and let go; the hold each one raised drops at once.
    await call(world.net, world.alice, 900, 14_000);
    await call(world.net, world.alice, 901, 14_000);
    await world.net.settle();
    expect(world.bob.calls).toHaveLength(world.sent);
    await catchUp(world);
  });

  it("two signals reach Carol, not Bob, and only the first comes late: the hold stays where it is, and nothing waits after the catch-up", async () => {
    const net = new Net();
    const alice = net.add("Alice", CommunitySession.create("Ghosts"));
    const bob = await net.admit(alice, "Bob");
    await net.settle();
    const carol = await net.admit(alice, "Carol");
    await net.settle();

    // Two large signals of Alice's reach Carol, not Bob; only the first comes to him later.
    net.members.delete("Bob");
    await call(net, alice, 1, 14_000);
    await call(net, alice, 2, 14_000);
    await net.settle();
    net.members.set("Bob", bob);
    const late = carol.got.filter(f => f.t === "group-msg").at(-2)!;

    for (const line of ["first", ...Array.from({ length: 80 }, (_, i) => `${i} ${"x".repeat(14_000)}`)]) {
      const sent = await alice.session.sendText(line, "Alice", net.now);
      if ("error" in sent) throw new Error(sent.error);
    }
    await net.settle();
    expect(bob.texts.length).toBeLessThan(81);
    await bob.session.handle(carol.session.myKey, clone(late));
    await net.settle();

    net.now += 25_000;
    bob.session.catchUp(alice.session.myKey);
    await net.settle();
    expect(bob.texts).toHaveLength(81);
    net.now += 1_000;
    await call(net, alice, 101);
    await net.settle();
    expect(bob.calls).toEqual([101]);
  });

  it("keeps no more than a replay's worth of places let go, when they come down", async () => {
    const net = new Net();
    const alice = net.add("Alice", CommunitySession.create("Ghosts"));
    const bob = await net.admit(alice, "Bob");
    await net.settle();
    await call(net, alice, 1);
    await net.settle();
    // Bob's pace for Alice, reached as the session keeps it: places above any seen, refused and let go in descending order.
    const pace = paceOf(bob, alice);
    const had = () => false;
    // Every other place: each one a run of its own.
    for (let i = 0; i < 2_000; i++) {
      const n = 1_000_000 - 2 * i;
      expect(pace.take("k", n, 1e9, net.now, had)).toBe(false);
      pace.letGo("k", n, had);
    }
    const runs = pace.gone.get("k")!;
    expect(runs).toHaveLength(COMMUNITY_LIMITS.replay);
    expect(runs.at(-1)).toEqual([1_000_000, 1_000_000]);
    // The places between join them: one run.
    for (let i = 0; i < 2 * COMMUNITY_LIMITS.replay; i++) pace.letGo("k", 1_000_000 - i, had);
    expect(pace.gone.get("k")).toEqual([[1_000_000 - 2 * COMMUNITY_LIMITS.replay + 1, 1_000_000]]);
  });

  it("places let go out of order, the one between them last, are passed by the hold at once", async () => {
    const net = new Net();
    const alice = net.add("Alice", CommunitySession.create("Ghosts"));
    const bob = await net.admit(alice, "Bob");
    await net.settle();
    await call(net, alice, 1);
    await net.settle();
    const pace = paceOf(bob, alice);
    const had = () => false;
    const n = 1_000_000;
    // The hold goes up on n; n + 1 and n + 3 are let go, then n + 2 (a frame late through a hub), then n is taken.
    expect(pace.take("k", n, 1e9, net.now, had)).toBe(false);
    for (const m of [n + 1, n + 3, n + 2, n + 4]) expect(pace.take("k", m, 1, net.now, had)).toBe(false);
    for (const m of [n + 1, n + 3, n + 2]) pace.letGo("k", m, had);
    expect(pace.gone.get("k")).toEqual([[n + 1, n + 3]]);
    expect(pace.take("k", n, 1, net.now + 60_000, had)).toBe(true);
    // The hold now waits on n + 4 only, never let go.
    expect(pace.held.get("k")?.low).toBe(n + 4);
  });

  it("more runs let go above a hold than it keeps: it keeps those nearest the hold", async () => {
    const net = new Net();
    const alice = net.add("Alice", CommunitySession.create("Ghosts"));
    const bob = await net.admit(alice, "Bob");
    await net.settle();
    await call(net, alice, 1);
    await net.settle();
    const pace = paceOf(bob, alice);
    const n = 1_000_000;
    // The hold goes up on n; every other place above it is let go (one run each), those between were taken already.
    expect(pace.take("k", n, 1e9, net.now, () => false)).toBe(false);
    const runs = COMMUNITY_LIMITS.replay + 50;
    for (let k = 1; k <= runs; k++) expect(pace.take("k", n + 2 * k, 1, net.now, () => false)).toBe(false);
    for (let k = 1; k <= runs; k++) pace.letGo("k", n + 2 * k, () => false);
    expect(pace.gone.get("k")).toHaveLength(COMMUNITY_LIMITS.replay);
    expect(pace.take("k", n, 1, net.now + 60_000, (m) => (m - n) % 2 === 1)).toBe(true);
    // The walk passes the nearest runs kept and the places taken between them, up to the first run forgotten.
    expect(pace.held.get("k")?.low).toBe(n + 2 * COMMUNITY_LIMITS.replay + 2);
  });
});
