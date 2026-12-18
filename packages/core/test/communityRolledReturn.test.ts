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
 * three syncs, every frame dropped as a duplicate (256 messages: 1,024 frames with one member, 3,840 with four).
 */

const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
interface Member { name: string; session: CommunitySession; online: boolean; texts: string[] }

/** Members on one network, catch-up answers paced by `step` (the member's app handled what came). */
class Net {
  readonly members = new Map<string, Member>();
  readonly sent: { to: string; frame: CommunityFrame }[] = [];
  now = 1_000_000;
  private waitingHandled: ((handled: boolean) => void)[] = [];
  private pending: Promise<unknown>[] = [];
  private hooks(member: Member): CommunitySessionHooks {
    const deliver = (to: Member | undefined, frame: CommunityFrame): boolean => {
      if (!to || !to.online || !member.online || to === member) return false;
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

describe("a community member back after the store rolled past what it missed", { timeout: 300_000 }, () => {
  it("is handed the store once by the member it syncs with, not on each of its next three syncs", async () => {
    const r = await rolledReturn(1, 600);
    expect(r).toMatchObject({ shown: COMMUNITY_LIMITS.store, once: true });
    expect(r.rounds).toEqual([COMMUNITY_LIMITS.store, 0, 0, 0, 0, 0]);
  });

  it("with four members to sync with: each hands the store once", async () => {
    const r = await rolledReturn(4, 600);
    expect(r).toMatchObject({ shown: COMMUNITY_LIMITS.store, once: true });
    expect(r.rounds).toEqual([4 * COMMUNITY_LIMITS.store, 0, 0, 0, 0, 0]);
  });

  it("back before the store rolled: handed what it missed once (as before)", async () => {
    const r = await rolledReturn(1, 200);
    expect(r).toMatchObject({ shown: 200, once: true });
    expect(r.rounds).toEqual([200, 0, 0, 0, 0, 0]);
  });
});
