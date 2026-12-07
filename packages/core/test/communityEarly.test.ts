import { describe, expect, it, vi } from "vitest";
import { createIdentity, identityFromSeedB64 } from "../src/identity";
vi.mock("../src/identity", async importOriginal => (await import("./support/verifyOnce")).verifyOnce(await importOriginal()));
import {
  COMMUNITY_LIMITS, CommunitySession, communityMessageId,
  type CommunityFrame, type CommunitySessionHooks, type CommunityState,
} from "../src/groupCommunity";
// covers: groups.edit, groups.reactions

/*
 * An application frame about a message (an edit's, a reaction's) that comes before the message is noted in the saved
 * state (`state.early`) and handed to the app again when the message comes. The notes are bounded: one whose frame
 * the store rolled past goes, and a message's notes go once it came. Any member can send frames about ids that never
 * come, so without the bound the list would grow in every other member's saved state.
 */

const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

interface Member { name: string; session: CommunitySession; apps: Record<string, unknown>[] }

/** A frame about a message, as the engine's edits and reactions are (`about` gives its id). */
const ABOUT = "about";

class Net {
  readonly members = new Map<string, Member>();
  now = 1_000_000;
  /** A frame to `to` this says to lose. */
  drop: (to: Member, frame: CommunityFrame) => boolean = () => false;
  private pending: Promise<unknown>[] = [];

  private hooks(member: Member): CommunitySessionHooks {
    const deliver = (to: Member | undefined, frame: CommunityFrame) => {
      if (!to || to === member || this.drop(to, frame)) return;
      this.pending.push(to.session.handle(member.session.myKey, clone(frame)));
    };
    return {
      save: async () => {},
      broadcast: frame => { for (const m of this.members.values()) deliver(m, frame); },
      direct: (to, frame) => deliver(this.byKey(to), frame),
      addressed: (to, frame) => deliver(this.byKey(to), frame),
      message: () => {},
      changed: () => {},
      clock: () => this.now,
      app: m => { member.apps.push(m.frame); },
      about: frame => frame.t === ABOUT && typeof frame.id === "string" ? frame.id : undefined,
    };
  }
  byKey(key: string): Member | undefined { for (const m of this.members.values()) if (m.session.myKey === key) return m; return undefined; }
  private add(name: string, state: CommunityState): Member {
    const member: Member = { name, session: null as unknown as CommunitySession, apps: [] };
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
    for (let i = 0; i < 400; i++) { const batch = this.pending.splice(0); if (!batch.length) break; await Promise.all(batch); }
  }
}

async function community() {
  const net = new Net();
  const alice = net.create("Alice");
  const bob = await net.admit(alice, "Bob");
  const carol = await net.admit(alice, "Carol");
  await net.settle();
  return { net, alice, bob, carol };
}

const aboutOf = (m: Member, id: string) => m.apps.filter(f => f.t === ABOUT && f.id === id);

describe("a community's frames about a message that came before it", { timeout: 120_000 }, () => {
  it("are handed to the app once more when the message comes, and their note goes", async () => {
    const { net, alice, bob, carol } = await community();
    // Bob's next frame is lost on its way to Carol; the admin's frame about it reaches her.
    let lose = true;
    net.drop = (to, f) => lose && to === carol && f.t === "group-msg" && f.s === bob.session.myKey;
    const sent = await bob.session.sendText("original", "Bob", 1_000);
    if ("error" in sent) throw new Error(sent.error);
    await net.settle();
    lose = false;
    const about = { t: ABOUT, id: sent.id };
    const said = await alice.session.sendApp(about, "Alice", 1_001);
    if ("error" in said) throw new Error(said.error);
    await net.settle();
    expect(aboutOf(carol, sent.id)).toEqual([about]);
    expect(carol.session.state.early?.[sent.id]).toHaveLength(1);

    // Asked again as the engine does while something is missing (every 5 s).
    for (let i = 0; i < 4; i++) {
      carol.session.catchUp(alice.session.myKey);
      await net.settle();
      net.now += 6_000;
    }
    expect(carol.session.state.store.some(f => communityMessageId(f.s, f.e, f.h, f.n) === sent.id)).toBe(true);
    expect(carol.session.state.early?.[sent.id]).toBeUndefined();
    expect(aboutOf(carol, sent.id)).toEqual([about, about]);
    // Members who had the message when the frame came are handed it once.
    expect(aboutOf(bob, sent.id)).toEqual([about]);
  });

  it("are noted no longer than the store keeps their frames: more than it holds, about ids that never come", async () => {
    const { alice, bob, carol, net } = await community();
    const frames = COMMUNITY_LIMITS.store + 44;
    for (let i = 0; i < frames; i++) {
      const id = communityMessageId(bob.session.myKey, bob.session.epoch, "0123456789abcdef", 1_000_000 + i);
      // A second apart: within the rate a member may send at.
      net.now += 1_000;
      const said = await alice.session.sendApp({ t: ABOUT, id }, "Alice", net.now);
      if ("error" in said) throw new Error(said.error);
      await net.settle();
    }
    expect(carol.apps.filter(f => f.t === ABOUT)).toHaveLength(frames);
    const notes = Object.keys(carol.session.state.early ?? {}).length;
    expect(notes).toBeGreaterThan(0);
    expect(notes).toBeLessThanOrEqual(COMMUNITY_LIMITS.store + 1);
  });
});
