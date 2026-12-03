// covers: calls.group.p2p, groups.community.send
import { describe, expect, it, vi } from "vitest";
import { createIdentity, identityFromSeedB64 } from "../src/identity";
vi.mock("../src/identity", async importOriginal => (await import("./support/verifyOnce")).verifyOnce(await importOriginal()));
import { CommunitySession, type CommunityFrame, type CommunitySessionHooks, type CommunityState } from "../src/groupCommunity";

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

const call = async (net: Net, m: Member, i: number, pad = 0) => {
  const sent = await m.session.sendApp({ t: CALL, i, ...(pad ? { sdp: "x".repeat(pad) } : {}) }, m.name, net.now);
  if ("error" in sent) throw new Error(sent.error);
};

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
});
