import { describe, expect, it, vi } from "vitest";
import { createIdentity, identityFromSeedB64 } from "../src/identity";
vi.mock("../src/identity", async importOriginal => (await import("./support/verifyOnce")).verifyOnce(await importOriginal()));
import { CommunitySession, type CommunityFrame, type CommunitySessionHooks, type CommunityState } from "../src/groupCommunity";
// covers: groups.community.leave

/*
 * A member that took a leave request saved it within a second (`persistSoon`): an app killed in that second came back
 * without it, and the leaver, whose app had forgotten the group, never said it again. The member stayed in every roster
 * for good. A request taken is saved before it counts as taken.
 */

const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

interface Member { name: string; session: CommunitySession; online: boolean; saved?: CommunityState }

class Net {
  readonly members = new Map<string, Member>();
  private pending: Promise<unknown>[] = [];

  hooks(member: Member): CommunitySessionHooks {
    const deliver = (to: Member | undefined, frame: CommunityFrame) => {
      if (!to || !to.online || !member.online || to === member) return;
      this.pending.push(to.session.handle(member.session.myKey, clone(frame)));
    };
    return {
      save: async state => { member.saved = clone(state); },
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
    for (let i = 0; i < 400; i++) {
      const batch = this.pending.splice(0);
      if (!batch.length) { await new Promise(resolve => setTimeout(resolve, 0)); if (!this.pending.length) break; continue; }
      await Promise.all(batch);
    }
  }
}

describe("a leave request a member takes", () => {
  it("is saved before the app can be killed: reopened at once, it still holds the request and commits it", async () => {
    const net = new Net();
    const carol = net.add("Carol", CommunitySession.create("Ghosts"));
    const bob = await net.admit(carol, "Bob");
    await net.settle();
    await carol.session.flush();
    // Bob leaves; his app quits at once, so nobody will say his leave again.
    await bob.session.leave();
    await net.settle();
    bob.online = false;
    expect(carol.session.state.pendingLeaves.map(r => net.byKey(r.s)?.name)).toEqual(["Bob"]);
    // Carol's app is killed right away: what is on disk is what comes back.
    expect(carol.saved?.pendingLeaves.map(r => r.s)).toEqual([bob.session.myKey]);
    net.members.delete("Carol");
    const reopened = net.add("Carol", clone(carol.saved!));
    expect(await reopened.session.commitPendingLeaves()).toBe(1);
    expect(reopened.session.roster.map(([key]) => net.byKey(key)?.name)).toEqual(["Carol"]);
  });
});
