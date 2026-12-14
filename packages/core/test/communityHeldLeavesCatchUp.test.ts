import { describe, expect, it, vi } from "vitest";
import { createIdentity, identityFromSeedB64 } from "../src/identity";
// Each leave statement checked counted, then answered as `verifyOnce` does: what is counted is the work the app does.
const leaveChecks = vi.hoisted(() => ({ count: 0 }));
vi.mock("../src/identity", async importOriginal => {
  const actual = (await import("./support/verifyOnce")).verifyOnce(await importOriginal());
  return { ...actual, verify: (signature: Uint8Array, message: Uint8Array, publicKey: Uint8Array) => {
    if (new TextDecoder().decode(message).startsWith('["ghostly-group/3 leave"')) leaveChecks.count++;
    return actual.verify(signature, message, publicKey);
  } };
});
import { CommunitySession, type CommunityFrame, type CommunitySessionHooks, type CommunityState } from "../src/groupCommunity";
// covers: groups.community.leave

/*
 * A member holds the signed leave of members still in until a hub commits it. Each commit it took checked every held
 * request again from the tip down to its member's admission, and that admission's signature: a catch-up of N commits
 * while holding L requests was N × L signature checks (~1.3 ms each in pure JS) and N × L walks of the history. Held
 * requests are checked again only when what the branch I follow gained could change their answer.
 */

const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

interface Member { name: string; session: CommunitySession; online: boolean }

/** Members on one network: what someone broadcasts reaches every online member. */
class Net {
  readonly members = new Map<string, Member>();
  private pending: Promise<unknown>[] = [];

  hooks(name: string): CommunitySessionHooks {
    const deliver = (to: Member | undefined, frame: CommunityFrame) => {
      const me = this.members.get(name)!;
      if (!to || !to.online || !me.online || to === me) return;
      this.pending.push(to.session.handle(me.session.myKey, clone(frame)));
    };
    return {
      save: async () => {},
      broadcast: frame => { for (const m of this.members.values()) deliver(m, frame); },
      direct: (to, frame) => deliver(this.byKey(to), frame),
      addressed: (to, frame) => deliver(this.byKey(to), frame),
      message: () => {},
      changed: () => {},
    };
  }
  byKey(key: string): Member | undefined { for (const m of this.members.values()) if (m.session.myKey === key) return m; return undefined; }
  add(name: string, state: CommunityState): Member {
    const member: Member = { name, session: null as unknown as CommunitySession, online: true };
    this.members.set(name, member);
    member.session = new CommunitySession(state, this.hooks(name));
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
    for (let i = 0; i < 400; i++) {
      const batch = this.pending.splice(0);
      if (!batch.length) { await sleep(0); if (!this.pending.length) break; continue; }
      await Promise.all(batch);
    }
  }
}

const LEAVERS = 12, COMMITS = 40;

describe("a member holding leaves catches up without checking them again at every commit", { timeout: 120_000 }, () => {
  it(`${COMMITS} commits taken while holding ${LEAVERS} requests: their signatures are not checked again per commit`, async () => {
    const net = new Net();
    const alice = net.add("Alice", CommunitySession.create("Ghosts"));
    const bob = await net.admit(alice, "Bob");
    const leavers: Member[] = [];
    for (let i = 0; i < LEAVERS; i++) leavers.push(await net.admit(alice, `J${i}`));
    await net.settle();
    // The admin is away when they leave: Bob holds every request, and nobody commits them.
    alice.online = false;
    for (const j of leavers) { await j.session.leave(); await net.settle(); j.online = false; }
    expect(bob.session.state.pendingLeaves.length).toBe(LEAVERS);
    // Bob is away while the admin signs on; then catches up.
    bob.online = false;
    alice.online = true;
    for (let i = 0; i < COMMITS; i++) await alice.session.rotate();
    await net.settle();
    bob.online = true;
    const before = leaveChecks.count;
    bob.session.catchUp(alice.session.myKey);
    await net.settle();
    expect(bob.session.state.chain.length).toBe(alice.session.state.chain.length);
    expect(bob.session.state.pendingLeaves.length).toBe(LEAVERS);
    expect(leaveChecks.count - before).toBeLessThan(COMMITS);
  });
});
