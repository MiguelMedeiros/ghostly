import { describe, expect, it } from "vitest";
import { createIdentity, identityFromSeedB64 } from "../src/identity";
import {
  COMMUNITY_LIMITS, CommunitySession,
  type CommunityFrame, type CommunitySessionHooks, type CommunityState,
} from "../src/groupCommunity";
// covers: groups.catch-up

/*
 * A member back after more was said than the store holds: what it missed below the store rolled out of every member's
 * store. Its sync said it had what is below the lowest number missing, which stayed below everything stored until the
 * gap was given up after `GAP_ASKS` syncs, so each member it synced with handed it the whole store again on its next
 * three syncs, every frame dropped as a duplicate (256 messages: 1,024 frames with one member, 3,840 with four). Now two
 * answers of a member that hand nothing below the same lowest stop only the syncs to that member from asking below it.
 */

const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
interface Member { name: string; session: CommunitySession; online: boolean; texts: string[] }

/** Members on one network, catch-up answers paced by `step` (the member's app handled what came). */
class Net {
  readonly members = new Map<string, Member>();
  readonly sent: { to: string; frame: CommunityFrame }[] = [];
  now = 1_000_000;
  /** Lost on the way: it never reaches `to`. */
  drop?: (from: string, to: string, frame: CommunityFrame) => boolean;
  private waitingHandled: ((handled: boolean) => void)[] = [];
  private pending: Promise<unknown>[] = [];
  private hooks(member: Member): CommunitySessionHooks {
    const deliver = (to: Member | undefined, frame: CommunityFrame): boolean => {
      if (!to || !to.online || !member.online || to === member) return false;
      if (this.drop?.(member.name, to.name, frame)) return true;
      this.sent.push({ to: to.name, frame });
      this.pending.push(to.session.handle(member.session.myKey, clone(frame)));
      return true;
    };
    return {
      save: async () => {},
      broadcast: frame => { for (const m of this.members.values()) deliver(m, frame); },
      direct: (to, frame) => deliver(this.byKey(to), frame),
      addressed: (to, frame) => deliver(this.byKey(to), frame),
      message: m => { member.texts.push(m.text); },
      changed: () => {},
      clock: () => this.now,
      handled: () => new Promise<boolean>(resolve => { this.waitingHandled.push(resolve); }),
    };
  }
  byKey(key: string): Member | undefined { for (const m of this.members.values()) if (m.session.myKey === key) return m; return undefined; }
  private add(name: string, state: CommunityState): Member {
    const member: Member = { name, session: null as unknown as CommunitySession, online: true, texts: [] };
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
  async settle(): Promise<void> {
    for (let i = 0; i < 400; i++) {
      const batch = this.pending.splice(0);
      if (!batch.length) { await new Promise(r => setTimeout(r, 0)); if (!this.pending.length) break; continue; }
      await Promise.all(batch);
    }
  }
  async step(): Promise<void> {
    for (const resolve of this.waitingHandled.splice(0)) resolve(true);
    await this.settle();
  }
}

async function say(net: Net, member: Member, text: string): Promise<void> {
  const sent = await member.session.sendText(text, member.name, net.now++);
  if ("error" in sent) throw new Error(sent.error);
  await net.settle();
}

/**
 * Carol and Dave say `said` in turn while Bob is away; back, Bob syncs with `helpers` members every 30 s (the engine's
 * pace), 6 times. Message frames handed to Bob per sync round.
 */
async function rolledReturn(helpers: number, said: number) {
  const net = new Net();
  const alice = net.create("Alice");
  const bob = await net.admit(alice, "Bob");
  const carol = await net.admit(alice, "Carol");
  const dave = await net.admit(alice, "Dave");
  const others = [alice];
  for (let i = others.length; i < helpers; i++) others.push(await net.admit(alice, `Helper ${i}`));
  await net.settle();
  bob.online = false;
  for (let i = 0; i < said / 2; i++) { await say(net, carol, `Carol ${i}`); await say(net, dave, `Dave ${i}`); }
  bob.online = true;
  const handed = () => net.sent.filter(x => x.to === "Bob" && x.frame.t === "group-msg").length;
  const rounds: number[] = [];
  for (let r = 0; r < 6; r++) {
    const from = handed();
    net.now += 30_000;
    for (const other of others) bob.session.catchUp(other.session.myKey);
    await net.settle();
    for (let i = 0; i < 40; i++) await net.step();
    rounds.push(handed() - from);
  }
  return { rounds, shown: bob.texts.length, once: new Set(bob.texts).size === bob.texts.length };
}

/** Bob's syncs to `to`, 30 s after the last, each answer handled; `during` runs while the answers are open. */
async function round(net: Net, bob: Member, to: Member[], during?: () => Promise<void>): Promise<void> {
  net.now += 30_000;
  for (const other of to) bob.session.catchUp(other.session.myKey);
  await net.settle();
  await during?.();
  for (let i = 0; i < 40; i++) await net.step();
}

describe("a community member back after the store rolled past what it missed", { timeout: 300_000 }, () => {
  // Twice, not once: one answer can't tell a frame out of its member's store from one lost on the way.
  it("is handed the store twice by the member it syncs with, not on each of its next three syncs", async () => {
    const r = await rolledReturn(1, 600);
    expect(r).toMatchObject({ shown: COMMUNITY_LIMITS.store, once: true });
    expect(r.rounds).toEqual([COMMUNITY_LIMITS.store, COMMUNITY_LIMITS.store, 0, 0, 0, 0]);
  });

  it("with four members to sync with: each hands the store twice", async () => {
    const r = await rolledReturn(4, 600);
    expect(r).toMatchObject({ shown: COMMUNITY_LIMITS.store, once: true });
    expect(r.rounds).toEqual([4 * COMMUNITY_LIMITS.store, 4 * COMMUNITY_LIMITS.store, 0, 0, 0, 0]);
  });

  it("back before the store rolled: handed what it missed once (as before)", async () => {
    const r = await rolledReturn(1, 200);
    expect(r).toMatchObject({ shown: 200, once: true });
    expect(r.rounds).toEqual([200, 0, 0, 0, 0, 0]);
  });
});

describe("what one member's answers lacked is still asked of the others, and of it again", { timeout: 300_000 }, () => {
  it("a first member to answer that itself missed the oldest: the next one still hands them", async () => {
    const net = new Net();
    const alice = net.create("Alice");
    const bob = await net.admit(alice, "Bob");
    const carol = await net.admit(alice, "Carol");
    const ann = await net.admit(alice, "Ann");
    await net.settle();
    // Ann was away for Carol's first 100 and has not caught up; Alice holds all 200 (no store rolled).
    bob.online = false; ann.online = false;
    for (let i = 0; i < 100; i++) await say(net, carol, `Carol ${i}`);
    ann.online = true;
    for (let i = 100; i < 200; i++) await say(net, carol, `Carol ${i}`);
    bob.online = true;
    // Back, Bob syncs Ann first, then Ann and Alice: Ann's two answers lacking Carol's first 100 stop only his syncs to Ann.
    await round(net, bob, [ann]);
    await round(net, bob, [ann]);
    expect(bob.texts).toHaveLength(100);
    for (let r = 0; r < 5; r++) await round(net, bob, [ann, alice]);
    expect(bob.texts).toHaveLength(200);
    expect(bob.session.missing(carol.session.myKey)).toBe(0);
  });

  it("the lowest frames of an answer lost on the way: the next answer hands them", async () => {
    const net = new Net();
    const alice = net.create("Alice");
    const bob = await net.admit(alice, "Bob");
    const carol = await net.admit(alice, "Carol");
    await net.settle();
    bob.online = false;
    for (let i = 0; i < 100; i++) await say(net, carol, `Carol ${i}`);
    bob.online = true;
    let dropped = 0;
    net.drop = (from, to, frame) => from === "Alice" && to === "Bob" && frame.t === "group-msg" && dropped++ < 10;
    await round(net, bob, [alice]);
    net.drop = undefined;
    expect(bob.texts).toHaveLength(90);
    for (let r = 0; r < 5; r++) await round(net, bob, [alice]);
    expect(bob.texts).toHaveLength(100);
  });

  it("a frame lost at the bottom of a later answer, after the lowest was sure, is asked again", async () => {
    const net = new Net();
    const alice = net.create("Alice");
    const bob = await net.admit(alice, "Bob");
    const carol = await net.admit(alice, "Carol");
    await net.settle();
    // Carol paced 2 s a message: unpaced, one author's sends stop short of rolling the store.
    bob.online = false;
    for (let i = 0; i < 300; i++) { net.now += 2_000; await say(net, carol, `Carol ${i}`); }
    bob.online = true;
    for (let r = 0; r < 3; r++) await round(net, bob, [alice]);
    expect(bob.texts).toHaveLength(COMMUNITY_LIMITS.store);
    // Away again for 10; back, the lowest of them is lost on the way: Alice's answer's lowest is higher than the sure
    // one, but one answer is not twice.
    bob.online = false;
    for (let i = 300; i < 310; i++) { net.now += 2_000; await say(net, carol, `Carol ${i}`); }
    bob.online = true;
    let dropped = 0;
    net.drop = (from, to, frame) => from === "Alice" && to === "Bob" && frame.t === "group-msg" && dropped++ < 1;
    await round(net, bob, [alice]);
    net.drop = undefined;
    expect(bob.texts).toHaveLength(COMMUNITY_LIMITS.store + 9);
    for (let r = 0; r < 5; r++) await round(net, bob, [alice]);
    expect(bob.texts).toHaveLength(COMMUNITY_LIMITS.store + 10);
  });

  it("a frame handed on live inside an answer says nothing of what that member's store holds", async () => {
    const net = new Net();
    const alice = net.create("Alice");
    const bob = await net.admit(alice, "Bob");
    const carol = await net.admit(alice, "Carol");
    await net.settle();
    bob.online = false;
    for (let i = 0; i < 100; i++) await say(net, carol, `Carol ${i}`);
    bob.online = true;
    // Alice's next two answers are lost on the way, but inside each Carol says one more, which reaches Bob only as
    // Alice hands it on live.
    const live: CommunityFrame[] = [];
    net.drop = (from, to, frame) => to === "Bob" && frame.t === "group-msg" && (from === "Alice" || (from === "Carol" && live.push(frame) > 0));
    for (let r = 0; r < 2; r++) {
      await round(net, bob, [alice], async () => {
        await say(net, carol, `Carol live ${r}`);
        await bob.session.handle(alice.session.myKey, { ...clone(live[live.length - 1]), lv: alice.session.myKey });
        await net.settle();
      });
    }
    net.drop = undefined;
    expect(bob.texts).toEqual(["Carol live 0", "Carol live 1"]);
    for (let r = 0; r < 4; r++) await round(net, bob, [alice]);
    expect(bob.texts).toHaveLength(102);
  });
});
