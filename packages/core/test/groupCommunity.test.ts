import { describe, expect, it, onTestFinished } from "vitest";
import { createIdentity, identityFromSeedB64, sign } from "../src/identity";
import { fromBase64Url, isZ32Key, toBase64Url, utf8Encode } from "../src/bytes";
import { confirmationTag, encryptText, epochKeys, newEpochSecret } from "../src/groupCrypto";
import {
// covers: groups.protocol.community-commits, groups.community.join, groups.community.remove, groups.community.leave, groups.community.late-joiner
  COMMUNITY_LIMITS, CommunitySession, communityCommitHash, communityGroupId, communityRoster, derivedSecret, communityUntaggedHash, leaveStands, leaveStatement, leaveStatement3, leftStatement, rosterHash, shortHash,
  signCommunity, verifyCommunityChain, verifyCommunityCommit,
  type CommunityCommit, type CommunityFrame, type CommunityIncomingMessage, type CommunityState,
} from "../src/groupCommunity";
import type { Roster } from "../src/groupCommits";

const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

interface Member { name: string; session: CommunitySession; saved: CommunityState; messages: CommunityIncomingMessage[]; online: boolean; seedB64: string }

/**
 * Members on one network where every frame someone broadcasts reaches every online member (what
 * the hubs do), `direct` and `addressed` reach one member, and nothing reaches whoever is offline.
 * Partitions: members only hear members of their own partition.
 */
class Net {
  readonly members = new Map<string, Member>();
  private pending: Promise<unknown>[] = [];
  partition: ((a: Member, b: Member) => boolean) | null = null;
  delivered = 0;
  /** Every frame that reached someone: who sent it, to whom, its type. */
  readonly log: { from: string; to: string; t: string }[] = [];
  /** How many times each member saved its state. */
  readonly saves = new Map<string, number>();
  /** The members' clock. */
  now = () => Date.now();
  /** The name each member's app shares (none by default). */
  readonly names = new Map<string, string>();
  /** Members that pass on what they take, as a hub's engine does (`passOn`), to everyone they reach but the sender. */
  readonly hubs = new Set<string>();
  /** The members' sequence floor (WISP 06 § Raised counters). */
  floor = 0;

  private deliver(from: string, to: Member | undefined, frame: object): boolean {
    const me = this.members.get(from)!;
    if (!to || !to.online || !me.online || to === me || (this.partition && !this.partition(me, to))) return false;
    this.delivered++;
    this.log.push({ from, to: to.name, t: String((frame as { t?: unknown }).t) });
    const session = to.session;
    this.pending.push(session.handle(me.session.myKey, clone(frame)).then(fresh => {
      if (!fresh || !this.hubs.has(to.name)) return;
      const out = session.passOn(frame);
      for (const m of this.members.values()) if (m !== me) this.deliver(to.name, m, out);
    }));
    return true;
  }

  private hooks(name: string) {
    const deliver = (to: Member | undefined, frame: CommunityFrame): boolean => this.deliver(name, to, frame);
    return {
      nick: () => this.names.get(name),
      seqFloor: () => this.floor,
      save: async (state: CommunityState) => { this.members.get(name)!.saved = state; this.saves.set(name, (this.saves.get(name) ?? 0) + 1); },
      broadcast: (frame: CommunityFrame) => [...this.members.values()].filter(m => deliver(m, frame)).length,
      direct: (to: string, frame: CommunityFrame) => { deliver(this.byKey(to), frame); },
      addressed: (to: string, frame: CommunityFrame) => { deliver(this.byKey(to), frame); },
      message: (m: CommunityIncomingMessage) => { this.members.get(name)!.messages.push(m); },
      changed: () => {},
      clock: () => this.now(),
    };
  }
  byKey(key: string): Member | undefined { for (const m of this.members.values()) if (m.session.myKey === key) return m; return undefined; }
  create(name: string): Member {
    const state = CommunitySession.create("Ghosts");
    const member: Member = { name, session: null as unknown as CommunitySession, saved: state, messages: [], online: true, seedB64: state.seedB64 };
    this.members.set(name, member);
    member.session = new CommunitySession(state, this.hooks(name));
    return member;
  }
  /** `by` admits a newcomer over the link (the entry session is not simulated: its frames are handed over). */
  async admit(by: Member, name: string, link = { g: by.session.id, host: by.session.entryKey }, at?: number): Promise<Member> {
    const seedB64 = createIdentity().seedB64;
    const key = identityFromSeedB64(seedB64).pubKeyZ32;
    const frames = await by.session.admit(key, at);
    await this.settle();
    const welcome = frames[frames.length - 1], pieces = frames.slice(0, -1);
    const joined = CommunitySession.join(link, clone(pieces), clone(welcome), seedB64);
    if ("error" in joined) throw new Error(joined.error);
    const member: Member = { name, session: null as unknown as CommunitySession, saved: joined.state, messages: [], online: true, seedB64 };
    this.members.set(name, member);
    member.session = new CommunitySession(joined.state, this.hooks(name));
    return member;
  }
  /** `by` lets in again a member who is out, with the key it had (it opened the link again). */
  async readmit(by: Member, member: Member): Promise<void> {
    const frames = await by.session.admit(identityFromSeedB64(member.seedB64).pubKeyZ32);
    await this.settle();
    const joined = CommunitySession.join({ g: by.session.id, host: by.session.entryKey }, clone(frames.slice(0, -1)), clone(frames[frames.length - 1]), member.seedB64);
    if ("error" in joined) throw new Error(joined.error);
    member.saved = joined.state;
    member.session = new CommunitySession(joined.state, this.hooks(member.name));
  }
  /** Two members meet (an edge opens): both say where they are. */
  async meet(a: Member, b: Member): Promise<void> {
    if (!a.online || !b.online) return;
    this.pending.push(b.session.handle(a.session.myKey, clone(a.session.syncFrame())), a.session.handle(b.session.myKey, clone(b.session.syncFrame())));
    await this.settle();
  }
  async settle(): Promise<void> {
    for (let i = 0; i < 200; i++) { const batch = this.pending.splice(0); if (!batch.length) break; await Promise.all(batch); }
  }
  texts(m: Member): string[] { return m.messages.map(x => x.text); }
  /** Restarts a member from what it saved. */
  async restart(m: Member): Promise<void> { await m.session.flush(); m.session = new CommunitySession(clone(m.saved), this.hooks(m.name)); }
}

/**
 * A commit signed by `signer` after `parent` (whose roster is `parentRoster`), as a member crafting
 * a branch by hand would: anything the rules let a member of that roster sign. Its tag is from `tag.secret` if given;
 * else, for a derived kind, from the secret derived from `tag.parent` or the parent's secret the signer holds; else from
 * a fresh one.
 */
function forge(signer: Member, parent: CommunityCommit, parentRoster: Roster, fields: Partial<CommunityCommit> & Pick<CommunityCommit, "k">, ts = 5, tag: { secret?: Uint8Array; parent?: Uint8Array } = {}): { commit: CommunityCommit; roster: Roster; secret: Uint8Array } {
  const base = { v: 2 as const, g: parent.g, e: parent.e + 1, p: communityCommitHash(parent), by: signer.session.myKey, ts, ...fields };
  const roster = communityRoster(parentRoster, base);
  if (!roster) throw new Error(`not allowed: ${fields.k}`);
  const d = { ...base, m: rosterHash(roster) } as Omit<CommunityCommit, "sig" | "c">;
  const held = signer.session.state.secrets[base.p], from = tag.parent ?? (held ? fromBase64Url(held) : undefined);
  const secret = tag.secret ?? (from && ["add", "role", "link"].includes(d.k) ? derivedSecret(from, communityUntaggedHash(d)) : newEpochSecret());
  return { commit: signCommunity({ ...d, c: confirmationTag(epochKeys(secret, parent.g, d.e).confirm, communityUntaggedHash(d)) }, identityFromSeedB64(signer.seedB64).seed), roster, secret };
}
/** `count` admissions of throwaway keys signed by `signer`, one after the other from `parent` (whose secret is `secret`, or the signer's), each tagged as derived. */
function addBranch(signer: Member, parent: CommunityCommit, parentRoster: Roster, count: number, secret?: Uint8Array): CommunityCommit[] {
  const out: CommunityCommit[] = [];
  for (let i = 0; i < count; i++) {
    const next = forge(signer, parent, parentRoster, { k: "add", s: createIdentity().pubKeyZ32 }, 5, { parent: secret });
    out.push(next.commit); parent = next.commit; parentRoster = next.roster; secret = next.secret;
  }
  return out;
}
const commitFrame = (commit: CommunityCommit) => ({ t: "group-commit", v: 2, g: commit.g, commit: clone(commit) });
/** The key with its last character swapped for the other one that decodes to the same bytes but is not canonical. */
const respell = (key: string) => { const a = "ybndrfg8ejkmcpqxot1uwisza345h769"; return key.slice(0, 51) + a[a.indexOf(key[51]) ^ 1]; };

/** A `group-name` record of `key` saying `nm`, sealed under `by`'s current epoch and signed by `by`, not by `key`. */
function namedFrame(by: Member, key: string, nv: number, nm: string) {
  const s = by.session, header = { g: s.id, e: s.epoch, h: shortHash(s.topHash), k: key, nv };
  const sig = toBase64Url(sign(utf8Encode(JSON.stringify(["ghostly-group/2 name", s.id, key, nv, nm])), identityFromSeedB64(by.seedB64).seed));
  const aad = JSON.stringify(["ghostly-group/2 name", header.g, header.e, header.h, header.k, header.nv]);
  const { n: nn, c } = encryptText(epochKeys(fromBase64Url(s.state.secrets[s.topHash]), s.id, s.epoch).message, aad, JSON.stringify({ nm, sig }));
  return { t: "group-name", v: 2, ...header, nn, c };
}

async function say(net: Net, m: Member, text: string): Promise<void> {
  const result = await m.session.sendText(text, m.name);
  if ("error" in result) throw new Error(result.error);
  await net.settle();
}

describe("community commits", () => {
  const admin = createIdentity(), bob = createIdentity(), carol = createIdentity();
  const n = toBase64Url(new Uint8Array(16).fill(7));
  const g = communityGroupId(admin.pubKeyZ32, n);
  const entry = createIdentity().pubKeyZ32;
  const make = (parent: CommunityCommit | null, parentRoster: CommunityCommit extends never ? never : Parameters<typeof communityRoster>[0], fields: Partial<CommunityCommit> & Pick<CommunityCommit, "k" | "by">, seed: Uint8Array) => {
    const base = { v: 2 as const, g, e: parent ? parent.e + 1 : 0, p: parent ? communityCommitHash(parent) : "", ts: 1, ...fields };
    const roster = communityRoster(parentRoster, base) ?? [];
    const d = { ...base, m: rosterHash(roster) } as Omit<CommunityCommit, "sig" | "c">;
    return { commit: signCommunity({ ...d, c: confirmationTag(epochKeys(newEpochSecret(), g, d.e).confirm, communityUntaggedHash(d)) }, seed), roster };
  };
  const genesis = make(null, null, { k: "create", by: admin.pubKeyZ32, x: entry, n }, admin.seed);
  const addBob = make(genesis.commit, genesis.roster, { k: "add", by: admin.pubKeyZ32, s: bob.pubKeyZ32 }, admin.seed);

  it("binds the group id to its genesis: another genesis cannot claim it", () => {
    expect(verifyCommunityChain(clone([genesis.commit, addBob.commit]))).toHaveProperty("chain");
    const other = createIdentity();
    const impostor = make(null, null, { k: "create", by: other.pubKeyZ32, x: entry, n }, other.seed);
    expect(verifyCommunityCommit(clone(impostor.commit), null, null, g)).toHaveProperty("error", "The group id is not this genesis's");
  });

  it("any member admits; only the admin removes, re-roles, rotates or re-links; a leave needs the leaver's signature", () => {
    // Bob, a member, admits Carol.
    const addCarol = make(addBob.commit, addBob.roster, { k: "add", by: bob.pubKeyZ32, s: carol.pubKeyZ32 }, bob.seed);
    expect(verifyCommunityCommit(clone(addCarol.commit), addBob.commit, addBob.roster)).toHaveProperty("commit");
    for (const k of ["remove", "role"] as const) {
      const c = make(addCarol.commit, addCarol.roster, { k, by: bob.pubKeyZ32, s: carol.pubKeyZ32 }, bob.seed);
      expect(verifyCommunityCommit(clone(c.commit), addCarol.commit, addCarol.roster)).toHaveProperty("error", "Unauthorized or inconsistent membership change");
    }
    const rotate = make(addCarol.commit, addCarol.roster, { k: "rotate", by: bob.pubKeyZ32 }, bob.seed);
    expect(verifyCommunityCommit(clone(rotate.commit), addCarol.commit, addCarol.roster)).toHaveProperty("error");
    const relink = make(addCarol.commit, addCarol.roster, { k: "link", by: bob.pubKeyZ32, x: "" }, bob.seed);
    expect(verifyCommunityCommit(clone(relink.commit), addCarol.commit, addCarol.roster)).toHaveProperty("error");
    // A leave committed by Bob for Carol needs Carol's signature, and cannot take the admin out.
    const ls = toBase64Url(sign(leaveStatement(g, carol.pubKeyZ32), carol.seed));
    const leave = make(addCarol.commit, addCarol.roster, { k: "leave", by: bob.pubKeyZ32, s: carol.pubKeyZ32, ls }, bob.seed);
    expect(verifyCommunityCommit(clone(leave.commit), addCarol.commit, addCarol.roster)).toHaveProperty("commit");
    const forged = make(addCarol.commit, addCarol.roster, { k: "leave", by: bob.pubKeyZ32, s: carol.pubKeyZ32, ls: toBase64Url(sign(leaveStatement(g, carol.pubKeyZ32), bob.seed)) }, bob.seed);
    expect(verifyCommunityCommit(clone(forged.commit), addCarol.commit, addCarol.roster)).toHaveProperty("error");
    const adminOut = make(addCarol.commit, addCarol.roster, { k: "leave", by: bob.pubKeyZ32, s: admin.pubKeyZ32, ls: toBase64Url(sign(leaveStatement(g, admin.pubKeyZ32), admin.seed)) }, bob.seed);
    expect(verifyCommunityCommit(clone(adminOut.commit), addCarol.commit, addCarol.roster)).toHaveProperty("error");
  });

  it("refuses a roster hash that does not match, a member twice, and a non-member signer", () => {
    const wrong = { ...make(addBob.commit, addBob.roster, { k: "add", by: bob.pubKeyZ32, s: carol.pubKeyZ32 }, bob.seed).commit };
    const badHash = signCommunity({ ...wrong, m: rosterHash(addBob.roster) }, bob.seed);
    expect(verifyCommunityCommit(clone(badHash), addBob.commit, addBob.roster)).toHaveProperty("error", "The roster hash does not match the change");
    const twice = make(addBob.commit, addBob.roster, { k: "add", by: admin.pubKeyZ32, s: bob.pubKeyZ32 }, admin.seed);
    expect(verifyCommunityCommit(clone(twice.commit), addBob.commit, addBob.roster)).toHaveProperty("error");
    const stranger = make(addBob.commit, addBob.roster, { k: "add", by: carol.pubKeyZ32, s: createIdentity().pubKeyZ32 }, carol.seed);
    expect(verifyCommunityCommit(clone(stranger.commit), addBob.commit, addBob.roster)).toHaveProperty("error");
  });
});

describe("community sessions", { timeout: 60_000 }, () => {
  it("a member admits with the admin away; the admin, back, is caught up by a member who is not the author", async () => {
    const net = new Net();
    const alice = net.create("alice");
    const bob = await net.admit(alice, "bob");
    alice.online = false;
    // Bob lets Carol in; neither needs Alice.
    const carol = await net.admit(bob, "carol");
    await net.meet(bob, carol);
    await say(net, carol, "carol here");
    await say(net, bob, "bob here");
    expect(net.texts(bob)).toEqual(["carol here", "bob here"]);
    expect(net.texts(carol)).toEqual(["carol here", "bob here"]);
    expect(carol.session.roster).toHaveLength(3);
    // Carol goes away before Alice returns: Bob hands Alice the commit and Carol's message.
    carol.online = false;
    alice.online = true;
    await net.meet(alice, bob);
    expect(alice.session.roster.map(([k]) => k)).toContain(carol.session.myKey);
    expect(net.texts(alice)).toEqual(expect.arrayContaining(["carol here", "bob here"]));
    // Names travel encrypted with the messages.
    expect(alice.session.state.nicks[carol.session.myKey]).toBe("carol");
  });

  it("a member's older message that comes after a newer one keeps the member's newer name, after a restart too", async () => {
    const net = new Net();
    const alice = net.create("alice");
    const bob = await net.admit(alice, "bob");
    const carol = await net.admit(alice, "carol");
    await net.meet(alice, bob); await net.meet(alice, carol); await net.meet(bob, carol);
    bob.online = false;
    for (const [text, nick, at] of [["hi", "Carol Old", 1000], ["hi again", "Carol New", 2000]] as const) {
      const sent = await carol.session.sendText(text, nick, at);
      if ("error" in sent) throw new Error(sent.error);
    }
    await net.settle();
    const [older, newer] = carol.session.state.store.filter(f => f.s === carol.session.myKey).slice(-2);
    bob.online = true;
    await bob.session.handle(carol.session.myKey, clone(newer));
    await bob.session.handle(carol.session.myKey, clone(older));
    expect(net.texts(bob)).toEqual(expect.arrayContaining(["hi", "hi again"]));
    expect(bob.session.state.nicks[carol.session.myKey]).toBe("Carol New");
    // The time the name came from is saved with it: the older one, handed again after a restart, still names nobody.
    await net.restart(bob);
    delete bob.session.state.seen[carol.session.myKey];
    await bob.session.handle(carol.session.myKey, clone(older));
    expect(bob.session.state.nicks[carol.session.myKey]).toBe("Carol New");
  });

  it("a member's name said from a clock far ahead gives way to the member's next one", async () => {
    const net = new Net();
    const now = 1_800_000_000_000;
    net.now = () => now;
    const alice = net.create("alice");
    const bob = await net.admit(alice, "bob");
    const carol = await net.admit(alice, "carol");
    await net.meet(alice, bob); await net.meet(alice, carol); await net.meet(bob, carol);
    // Carol's clock runs a day ahead, then is set right.
    for (const [text, nick, at] of [["hi", "Carol Ahead", now + 86_400_000], ["hi again", "Carol Fixed", now + 1000]] as const) {
      const sent = await carol.session.sendText(text, nick, at);
      if ("error" in sent) throw new Error(sent.error);
      await net.settle();
    }
    expect(net.texts(bob)).toEqual(expect.arrayContaining(["hi", "hi again"]));
    expect(bob.session.state.nicks[carol.session.myKey]).toBe("Carol Fixed");
  });

  it("a member whose clock stays a day ahead: an older message after a newer one keeps the newer name", async () => {
    const net = new Net();
    const now = 1_800_000_000_000;
    net.now = () => now;
    const alice = net.create("alice");
    const bob = await net.admit(alice, "bob");
    const carol = await net.admit(alice, "carol");
    await net.meet(alice, bob); await net.meet(alice, carol); await net.meet(bob, carol);
    bob.online = false;
    for (const [text, nick, at] of [["hi", "Carol Old", now + 86_400_000], ["hi again", "Carol New", now + 86_400_000 + 1000]] as const) {
      const sent = await carol.session.sendText(text, nick, at);
      if ("error" in sent) throw new Error(sent.error);
    }
    await net.settle();
    const [older, newer] = carol.session.state.store.filter(f => f.s === carol.session.myKey).slice(-2);
    bob.online = true;
    await bob.session.handle(carol.session.myKey, clone(newer));
    await bob.session.handle(carol.session.myKey, clone(older));
    expect(bob.session.state.nicks[carol.session.myKey]).toBe("Carol New");
  });

  it.each([["an hour", 3_600_000], ["2 minutes", 2 * 60_000]])("a catch-up message written %s before the edge said the new name keeps the new name", async (_, before) => {
    const net = new Net();
    const now = 1_800_000_000_000;
    net.now = () => now;
    const alice = net.create("alice");
    const bob = await net.admit(alice, "bob");
    const carol = await net.admit(alice, "carol");
    await net.meet(alice, bob); await net.meet(alice, carol); await net.meet(bob, carol);
    // Bob comes back: the edge says Carol's new name, then the catch-up hands him one she wrote before it.
    bob.online = false;
    const sent = await carol.session.sendText("before rename", "Carol Old", now - before);
    if ("error" in sent) throw new Error(sent.error);
    await net.settle();
    const [older] = carol.session.state.store.filter(f => f.s === carol.session.myKey).slice(-1);
    bob.online = true;
    await bob.session.setNick(carol.session.myKey, "Carol New");
    await bob.session.handle(carol.session.myKey, clone(older));
    expect(bob.session.state.nicks[carol.session.myKey]).toBe("Carol New");
  });

  /** Alice, the hub, has an edge with Bob and with Carol; Bob and Carol have none with each other. Everyone shares a name. */
  async function namedThroughHub(): Promise<{ net: Net; alice: Member; bob: Member; carol: Member }> {
    const net = new Net();
    const alice = net.create("alice");
    const bob = await net.admit(alice, "bob");
    const carol = await net.admit(alice, "carol");
    net.partition = (a, b) => a === alice || b === alice;
    for (const m of [alice, bob, carol]) net.names.set(m.name, m.name[0].toUpperCase() + m.name.slice(1));
    return { net, alice, bob, carol };
  }

  it("a member who never writes is named to a member it has no edge with: its name record goes through the hub", async () => {
    const { net, alice, bob, carol } = await namedThroughHub();
    net.hubs.add("alice");
    for (const m of [alice, bob, carol]) await m.session.sayName();
    await net.settle();
    expect(bob.session.state.nicks[carol.session.myKey]).toBe("Carol");
    expect(carol.session.state.nicks[bob.session.myKey]).toBe("Bob");
    expect(bob.session.state.nicks[alice.session.myKey]).toBe("Alice");
    expect(net.texts(bob)).toEqual([]);
    // Said once per start: the next tick says nothing again.
    const said = net.log.filter(l => l.t === "group-name").length;
    await carol.session.sayName();
    await net.settle();
    expect(net.log.filter(l => l.t === "group-name").length).toBe(said);
    // A rename is said again.
    net.names.set("carol", "Carol B");
    net.now = () => Date.now() + 1000;
    await carol.session.sayName();
    await net.settle();
    expect(bob.session.state.nicks[carol.session.myKey]).toBe("Carol B");
  });

  it("a member away when the record went round is handed it at its next sync, by a hub that restarted since", async () => {
    const { net, alice, bob, carol } = await namedThroughHub();
    bob.online = false;
    await carol.session.sayName();
    await net.settle();
    expect(alice.session.state.nicks[carol.session.myKey]).toBe("Carol");
    await net.restart(alice);
    bob.online = true;
    await net.meet(alice, bob);
    expect(bob.session.state.nicks[carol.session.myKey]).toBe("Carol");
    // In step now: their syncs hand no record again.
    const handed = net.log.filter(l => l.t === "group-name").length;
    await net.meet(alice, bob);
    expect(net.log.filter(l => l.t === "group-name").length).toBe(handed);
  });

  it("through a hub that does not pass the record on (an app from before), the name comes once the two meet", async () => {
    const { net, bob, carol } = await namedThroughHub();
    for (const m of [bob, carol]) await m.session.sayName();
    await net.settle();
    expect(bob.session.state.nicks[carol.session.myKey]).toBeUndefined();
    net.partition = null;
    await net.meet(bob, carol);
    expect(bob.session.state.nicks[carol.session.myKey]).toBe("Carol");
    expect(carol.session.state.nicks[bob.session.myKey]).toBe("Bob");
  });

  it("a copy started from older state signs its name record again once, the name unchanged, above the one it holds", async () => {
    const { net, bob, carol } = await namedThroughHub();
    const now = 1_800_000_000_000;
    net.now = () => now;
    const first = carol.session.nameFrame()!;
    net.floor = 1000;
    await net.restart(carol);
    const raised = carol.session.nameFrame()!;
    expect(raised.nv).toBeGreaterThan(first.nv);
    expect(carol.session.nameFrame()!.nv).toBe(raised.nv);
    // A member that held the first takes the raised one.
    expect(await bob.session.handle(carol.session.myKey, clone(first))).toBe(true);
    expect(await bob.session.handle(carol.session.myKey, clone(raised))).toBe(true);
    expect(bob.session.state.names![carol.session.myKey].v).toBe(raised.nv);
  });

  it("a name record is taken only when newer, signed by its member, and newer than the name a message said", async () => {
    const { net, alice, bob, carol } = await namedThroughHub();
    net.partition = null;
    const now = 1_800_000_000_000;
    net.now = () => now;
    await carol.session.sayName();
    await net.settle();
    const frame = carol.session.nameFrame()!;
    expect(bob.session.state.nicks[carol.session.myKey]).toBe("Carol");
    // Alice seals a record of Carol's under her own signature: not taken.
    const forged = namedFrame(alice, carol.session.myKey, now + 5000, "Not Carol");
    expect(await bob.session.handle(alice.session.myKey, forged)).toBe(false);
    expect(bob.session.state.nicks[carol.session.myKey]).toBe("Carol");
    // The same record again is not new: a hub passes it on once.
    expect(await bob.session.handle(alice.session.myKey, clone(frame))).toBe(false);
    // A message Carol writes later names her; her older record, handed again, does not take it back.
    const sent = await carol.session.sendText("hi", "Carol Msg", now + 2000);
    if ("error" in sent) throw new Error(sent.error);
    await net.settle();
    expect(bob.session.state.nicks[carol.session.myKey]).toBe("Carol Msg");
    delete bob.session.state.names![carol.session.myKey];
    expect(await bob.session.handle(alice.session.myKey, clone(frame))).toBe(true);
    expect(bob.session.state.nicks[carol.session.myKey]).toBe("Carol Msg");
  });

  it("adding derives the next secret: members compute it, the newcomer cannot go back", async () => {
    const net = new Net();
    const alice = net.create("alice");
    await say(net, alice, "before bob");
    const bob = await net.admit(alice, "bob");
    const hashes = alice.session.state.chain.map(c => communityCommitHash(c));
    expect(alice.session.state.secrets[hashes[1]]).toBe(bob.session.state.secrets[hashes[1]]);
    expect(bob.session.state.secrets[hashes[0]]).toBeUndefined();
    // Alice's store has "before bob", but a sync does not hand it to Bob: he was not a member then.
    await net.meet(alice, bob);
    expect(net.texts(bob)).toEqual([]);
    const carol = await net.admit(bob, "carol");
    // Alice derives Carol's epoch herself: nothing was sealed to her for it.
    expect(alice.session.state.secrets[carol.session.topHash]).toBe(carol.session.state.secrets[carol.session.topHash]);
  });

  it("an admission whose tag is not the derived secret's is not taken nor passed on: the group goes on", async () => {
    const net = new Net();
    const alice = net.create("alice");
    const bob = await net.admit(alice, "bob"), carol = await net.admit(alice, "carol"), mallory = await net.admit(alice, "mallory");
    for (const [a, b] of [[alice, bob], [alice, carol], [alice, mallory], [bob, carol], [bob, mallory], [carol, mallory]]) await net.meet(a, b);
    const before = alice.session.topHash;
    // Mallory signs an admission with a tag from a secret of her own: nobody, her included, could derive that epoch.
    const bad = forge(mallory, alice.session.top, alice.session.roster, { k: "add", s: createIdentity().pubKeyZ32 }, Date.now(), { secret: newEpochSecret() }).commit;
    for (const m of [alice, bob, carol]) expect(await m.session.handle(mallory.session.myKey, commitFrame(bad))).toBe(false);
    await net.settle();
    for (const m of [alice, bob, carol]) { expect(m.session.topHash).toBe(before); expect(m.session.canSend).toBe(true); }
    await say(net, bob, "still talking");
    expect(net.texts(alice)).toContain("still talking");
    expect(net.texts(carol)).toContain("still talking");
    // Her admission with the right tag is taken as any.
    const good = forge(mallory, alice.session.top, alice.session.roster, { k: "add", s: createIdentity().pubKeyZ32 }, Date.now()).commit;
    for (const m of [alice, bob, carol]) expect(await m.session.handle(mallory.session.myKey, commitFrame(good))).toBe(true);
    for (const m of [alice, bob, carol]) { expect(m.session.topHash).toBe(communityCommitHash(good)); expect(m.session.canSend).toBe(true); }
  });

  it("a removal gives everyone else a fresh secret; the removed member reads nothing after and is told", async () => {
    const net = new Net();
    const alice = net.create("alice");
    const bob = await net.admit(alice, "bob"), carol = await net.admit(alice, "carol");
    await net.meet(alice, bob); await net.meet(alice, carol);
    await alice.session.remove(carol.session.myKey);
    await net.settle();
    expect(carol.session.status).toBe("removed");
    expect(Object.keys(carol.session.state.secrets)).toEqual([]);
    expect(bob.session.canSend).toBe(true);
    await say(net, bob, "after carol");
    expect(net.texts(alice)).toContain("after carol");
    expect(net.texts(carol)).not.toContain("after carol");
    // A member cannot remove anyone.
    await expect(bob.session.remove(alice.session.myKey)).rejects.toThrow(/Only the admin/);
  });

  it("a removed member is heard no more, even signing for an epoch it was in, and is not handed on", async () => {
    const net = new Net();
    const alice = net.create("alice");
    const bob = await net.admit(alice, "bob"), carol = await net.admit(alice, "carol");
    await net.meet(alice, bob); await net.meet(alice, carol); await net.meet(bob, carol);
    // Carol's app keeps its state from before the removal, secrets and all.
    const stale = clone(carol.saved);
    await alice.session.remove(carol.session.myKey);
    await net.settle();
    expect(bob.session.wasRemoved(carol.session.myKey)).toBe(true);
    const captured: CommunityFrame[] = [];
    const kept = new CommunitySession(stale, { save: async () => {}, broadcast: f => { captured.push(f); }, direct: () => {}, addressed: () => {}, message: () => {}, changed: () => {} });
    await kept.sendText("still here", "carol");
    const frame = captured.find(f => (f as { t?: string }).t === "group-msg")!;
    expect(frame).toBeTruthy();
    // Handed on by a member still in (or by carol again, under a new key): not taken, not passed on.
    expect(await bob.session.handle(alice.session.myKey, clone(frame))).toBe(false);
    await net.settle();
    expect(net.texts(bob)).not.toContain("still here");
  });

  it("a frame its author did not sign never takes a place among those waiting", async () => {
    const net = new Net();
    const alice = net.create("alice");
    const bob = await net.admit(alice, "bob");
    await net.meet(alice, bob);
    const captured: CommunityFrame[] = [];
    const quiet = new CommunitySession(clone(alice.saved), { save: async () => {}, broadcast: f => { captured.push(f); }, direct: () => {}, addressed: () => {}, message: () => {}, changed: () => {} });
    await quiet.sendText("hi", "alice");
    const frame = captured.find(f => (f as { t?: string }).t === "group-msg") as unknown as Record<string, unknown>;
    // An epoch bob does not know yet, and a signature that is not alice's.
    for (let n = 0; n < COMMUNITY_LIMITS.waiting + 4; n++) await bob.session.handle(alice.session.myKey, { ...frame, e: (frame.e as number) + 1, n, sig: toBase64Url(new Uint8Array(64)) });
    expect((bob.session as unknown as { waiting: unknown[] }).waiting).toHaveLength(0);
  });

  it("drops a message or a commit whose key is respelled in its last character, and does not reject", async () => {
    const net = new Net();
    const alice = net.create("alice");
    const bob = await net.admit(alice, "bob");
    await net.meet(alice, bob);
    const captured: CommunityFrame[] = [];
    const quiet = new CommunitySession(clone(alice.saved), { save: async () => {}, broadcast: f => { captured.push(f); }, direct: () => {}, addressed: () => {}, message: () => {}, changed: () => {} });
    await quiet.sendText("hi", "alice");
    const frame = captured.find(f => (f as { t?: string }).t === "group-msg") as unknown as Record<string, unknown>;
    // The same 32 bytes under another last character: not alice's key, and not a key at all (WISP 02).
    const s = respell(alice.session.myKey);
    expect(isZ32Key(s)).toBe(false);
    // A respelled key is refused at parse, so `publicKeyFromZ32` is never reached with one (it would throw, and the
    // rejection would tear down the paired session the frame came over).
    await expect(bob.session.handle(alice.session.myKey, { ...frame, s })).resolves.toBe(false);
    const top = bob.session.top, roster = bob.session.roster;
    const commit = forge(alice, top, roster, { k: "add", s: createIdentity().pubKeyZ32 }).commit;
    await expect(bob.session.handle(alice.session.myKey, commitFrame({ ...commit, by: s }))).resolves.toBe(false);
    await expect(bob.session.handle(alice.session.myKey, commitFrame({ ...commit, e: commit.e + 1, by: s }))).resolves.toBe(false);
    expect(bob.session.topHash).toBe(communityCommitHash(top));
    expect(net.texts(bob)).toEqual([]);
  });

  it("seals a fresh commit's secret to every member but one whose key an older build pinned respelled", async () => {
    const net = new Net();
    const alice = net.create("alice");
    const bob = await net.admit(alice, "bob");
    const carol = await net.admit(alice, "carol");
    // Carol as a build before `MEMBER_KEY` was canonical could have added her: under a respelled key, in the chain
    // every member stored.
    const s = respell(carol.session.myKey);
    const stored = (m: Member) => { const saved = clone(m.saved); saved.chain.find(c => c.k === "add" && c.s === carol.session.myKey)!.s = s; return saved; };
    const sealed: string[] = [], committed: CommunityFrame[] = [];
    const quiet = (saved: CommunityState) => new CommunitySession(saved, { save: async () => {}, broadcast: f => committed.push(f), direct: () => {}, addressed: (to, f) => { if ((f as { t?: string }).t === "group-secret") sealed.push(to); }, message: () => {}, changed: () => {} });
    const admin = quiet(stored(alice)), member = quiet(stored(bob));
    expect(admin.roster.map(([k]) => k)).toContain(s);
    await expect(admin.rotate()).resolves.toBeUndefined();
    expect(sealed).toEqual([bob.session.myKey]);
    expect(admin.canSend).toBe(true);
    // The others take the commit: a community commit carries the roster's hash, not its keys.
    await expect(member.handle(alice.session.myKey, clone(committed[0]))).resolves.toBe(true);
    expect(member.topHash).toBe(admin.topHash);
  });

  it("a leave is committed by another member on the leaver's request, with a fresh secret", async () => {
    const net = new Net();
    const alice = net.create("alice");
    const bob = await net.admit(alice, "bob"), carol = await net.admit(alice, "carol");
    alice.online = false;
    await net.meet(bob, carol);
    await carol.session.leave();
    await net.settle();
    expect(carol.session.status).toBe("left");
    expect(bob.session.state.pendingLeaves.map(r => r.s)).toEqual([carol.session.myKey]);
    expect(await bob.session.commitPendingLeaves()).toBe(1);
    await net.settle();
    expect(bob.session.roster).toHaveLength(2);
    expect(bob.session.top.k).toBe("leave");
    // Alice, back, gets the leave and its fresh secret from Bob.
    alice.online = true;
    await net.meet(alice, bob);
    expect(alice.session.roster).toHaveLength(2);
    expect(alice.session.canSend).toBe(true);
    await say(net, alice, "just us");
    expect(net.texts(bob)).toContain("just us");
  });

  it("the admin role does not go to a member whose leave the admin holds, and the leave is then committed", async () => {
    const net = new Net();
    const alice = net.create("alice");
    const bob = await net.admit(alice, "bob"), carol = await net.admit(alice, "carol");
    await net.meet(alice, bob); await net.meet(alice, carol);
    await bob.session.leave();
    await net.settle();
    expect(alice.session.state.pendingLeaves.map(r => r.s)).toEqual([bob.session.myKey]);
    await expect(alice.session.transferAdmin(bob.session.myKey)).rejects.toThrow("This member has left the group. Make someone else the admin.");
    expect(alice.session.isAdmin).toBe(true);
    expect(await alice.session.commitPendingLeaves()).toBe(1);
    expect(alice.session.roster.map(([k]) => k)).not.toContain(bob.session.myKey);
    await expect(alice.session.transferAdmin(carol.session.myKey)).resolves.toBeUndefined();
  });

  it("what a member said before it left reaches a member who was away; what a removed one said does not", async () => {
    for (const how of ["leave", "remove"] as const) {
      const net = new Net();
      const alice = net.create("alice");
      const bob = await net.admit(alice, "bob"), carol = await net.admit(alice, "carol"), dave = await net.admit(alice, "dave");
      await net.meet(alice, bob); await net.meet(alice, carol); await net.meet(bob, carol); await net.meet(alice, dave);
      dave.online = false;
      await say(net, bob, "bob 1");
      await say(net, bob, "thanks all, leaving now");
      if (how === "leave") { await bob.session.leave(); await net.settle(); expect(await alice.session.commitPendingLeaves()).toBe(1); }
      else await alice.session.remove(bob.session.myKey);
      await net.settle();
      expect(carol.session.wasRemoved(bob.session.myKey)).toBe(true);
      await say(net, alice, "alice 1");
      expect(net.texts(carol)).toEqual(["bob 1", "thanks all, leaving now", "alice 1"]);
      // Dave is back: Carol hands on what he missed, Bob's lines included when Bob left by himself.
      dave.online = true;
      await net.meet(dave, carol);
      expect(dave.session.wasRemoved(bob.session.myKey)).toBe(true);
      expect(net.texts(dave)).toEqual(how === "leave" ? ["bob 1", "thanks all, leaving now", "alice 1"] : ["alice 1"]);
    }
  });

  it("what a member signs after it left, from a copy of its state, is not heard nor handed on, even with a mark of its own", async () => {
    const net = new Net();
    const alice = net.create("alice");
    const bob = await net.admit(alice, "bob"), carol = await net.admit(alice, "carol"), mallory = await net.admit(alice, "mallory");
    const dave = await net.admit(alice, "dave");
    await net.meet(alice, bob); await net.meet(alice, carol); await net.meet(alice, mallory); await net.meet(alice, dave);
    dave.online = false;
    await say(net, bob, "bob before");
    // Bob keeps a copy of his state (a modified app, or a backup restored), then leaves; Alice commits it and writes.
    await bob.session.flush();
    const kept = clone(bob.saved);
    await bob.session.leave(); await net.settle();
    expect(await alice.session.commitPendingLeaves()).toBe(1);
    await net.settle();
    await say(net, alice, "alice after");
    expect(carol.session.wasRemoved(bob.session.myKey)).toBe(true);
    // From the copy, Bob signs for the epoch he still holds the secret of; Mallory hands it on as a hub would.
    const said: CommunityFrame[] = [];
    const copy = new CommunitySession(kept, { save: async () => {}, broadcast: (f: CommunityFrame) => { said.push(f); return 1; }, direct: () => {}, addressed: () => {}, message: () => {}, changed: () => {}, clock: () => net.now() });
    expect("id" in (await copy.sendText("bob AFTER he left", "bob"))).toBe(true);
    const after = said.find(f => f.t === "group-msg")!;
    // A mark of the leave signed by someone other than its committer is not taken.
    const leave = alice.saved.chain[alice.saved.chain.length - 1];
    expect(leave.k).toBe("leave");
    const h = communityCommitHash(leave), hi = { [`${(after as { e: number }).e}:${(after as { h: string }).h}`]: 1_000 };
    const forged = { t: "group-left", v: 2, g: alice.session.id, h, hi, sig: toBase64Url(sign(leftStatement(alice.session.id, h, hi), identityFromSeedB64(mallory.seedB64).seed)) };
    expect(await carol.session.handle(mallory.session.myKey, clone(forged))).toBe(false);
    expect(await carol.session.handle(mallory.session.myKey, clone(after))).toBe(false);
    expect(net.texts(carol)).toEqual(["bob before", "alice after"]);
    // Nor is it kept for a catch-up: Dave, away all along, gets Bob's line from before his leave, not the later one.
    dave.online = true;
    await net.meet(dave, carol);
    expect(net.texts(dave)).toEqual(["bob before", "alice after"]);
    // A removed member, for comparison: nothing of his is heard after the commit.
    const erin = await net.admit(alice, "erin");
    await net.meet(alice, erin);
    await erin.session.flush();
    const erinKept = clone(erin.saved);
    await alice.session.remove(erin.session.myKey); await net.settle();
    const erinSaid: CommunityFrame[] = [];
    const erinCopy = new CommunitySession(erinKept, { save: async () => {}, broadcast: (f: CommunityFrame) => { erinSaid.push(f); return 1; }, direct: () => {}, addressed: () => {}, message: () => {}, changed: () => {}, clock: () => net.now() });
    await erinCopy.sendText("erin after", "erin");
    expect(await carol.session.handle(mallory.session.myKey, clone(erinSaid.find(f => f.t === "group-msg")!))).toBe(false);
    expect(net.texts(carol)).not.toContain("erin after");
  });

  it("a leave's mark reaches only as far as its committer heard the leaver without a gap", async () => {
    for (const jump of [3, 300]) {
      const net = new Net();
      const alice = net.create("alice");
      const bob = await net.admit(alice, "bob"), carol = await net.admit(alice, "carol"), mallory = await net.admit(alice, "mallory");
      const dave = await net.admit(alice, "dave");
      await net.meet(alice, bob); await net.meet(alice, carol); await net.meet(alice, mallory); await net.meet(alice, dave);
      dave.online = false;
      await say(net, bob, "bob 1");
      await say(net, bob, "bob 2");
      // Bob numbers his next frame past some he never sends (a modified app), keeps a copy of his state and leaves.
      bob.session.state.seq += jump;
      await say(net, bob, "bob 3");
      await bob.session.flush();
      const kept = clone(bob.saved);
      await bob.session.leave(); await net.settle();
      expect(await alice.session.commitPendingLeaves()).toBe(1);
      await net.settle();
      expect(net.texts(carol)).toEqual(["bob 1", "bob 2", "bob 3"]);
      // From the copy, Bob signs a new line numbered in the gap; Mallory hands it on as a hub would.
      kept.seq = 1 + jump;
      const said: CommunityFrame[] = [];
      const copy = new CommunitySession(kept, { save: async () => {}, broadcast: (f: CommunityFrame) => { said.push(f); return 1; }, direct: () => {}, addressed: () => {}, message: () => {}, changed: () => {}, clock: () => net.now() });
      expect("id" in (await copy.sendText("bob AFTER he left", "bob"))).toBe(true);
      const after = said.find(f => f.t === "group-msg") as CommunityFrame & { n: number };
      expect(after.n).toBe(1 + jump);
      expect(await carol.session.handle(mallory.session.myKey, clone(after))).toBe(false);
      expect(net.texts(carol)).toEqual(["bob 1", "bob 2", "bob 3"]);
      // Dave, away all along, is not handed it either; what Bob said before the gap still reaches him.
      dave.online = true;
      await net.meet(dave, carol);
      expect(net.texts(dave)).not.toContain("bob AFTER he left");
      if (jump < COMMUNITY_LIMITS.replay) expect(net.texts(dave)).toEqual(["bob 1", "bob 2"]);
    }
  });

  it("the member who committed a leave cannot change its mark once taken", async () => {
    const net = new Net();
    const alice = net.create("alice");
    const bob = await net.admit(alice, "bob"), carol = await net.admit(alice, "carol"), dave = await net.admit(alice, "dave");
    await net.meet(alice, bob); await net.meet(alice, carol); await net.meet(alice, dave);
    dave.online = false;
    await say(net, bob, "bob before");
    await bob.session.leave(); await net.settle();
    expect(await alice.session.commitPendingLeaves()).toBe(1);
    await net.settle();
    const h = communityCommitHash(alice.saved.chain[alice.saved.chain.length - 1]);
    // Another mark for the same leave, signed by its committer: not taken, nor handed on, nor saved again.
    const hi = {}, again = { t: "group-left", v: 2, g: alice.session.id, h, hi, sig: toBase64Url(sign(leftStatement(alice.session.id, h, hi), identityFromSeedB64(alice.seedB64).seed)) };
    expect(await carol.session.handle(alice.session.myKey, clone(again))).toBe(false);
    dave.online = true;
    await net.meet(dave, carol);
    expect(net.texts(dave)).toContain("bob before");
  });

  it("what was said on the branch of a leave that lost reaches a member who was never on that branch", async () => {
    // The admin leaves; the members are in two parts for a while (the hub they shared is gone), and a member of
    // each part commits the same leave: two branches, each with its own fresh secret. Each part talks meanwhile.
    const net = new Net();
    const alice = net.create("alice");
    const bob = await net.admit(alice, "bob"), carol = await net.admit(alice, "carol"), dave = await net.admit(alice, "dave"), erin = await net.admit(alice, "erin");
    await alice.session.transferAdmin(carol.session.myKey);
    await net.settle();
    await alice.session.leave();
    await net.settle();
    alice.online = false;
    const left = [bob, erin];
    net.partition = (a, b) => left.includes(a) === left.includes(b);
    expect(await bob.session.commitPendingLeaves()).toBe(1);
    await net.settle();
    expect(await carol.session.commitPendingLeaves()).toBe(1);
    await net.settle();
    expect(bob.session.topHash).not.toBe(carol.session.topHash);
    await say(net, bob, "said in bob's part");
    await say(net, carol, "said in carol's part");
    expect(net.texts(erin)).toContain("said in bob's part");
    expect(net.texts(dave)).toContain("said in carol's part");
    // The parts meet through Bob and Carol: both end on one branch, and each reads what the other part said.
    net.partition = (a, b) => (a === bob && b === carol) || (a === carol && b === bob);
    await net.meet(bob, carol);
    await net.meet(bob, carol);
    expect(bob.session.topHash).toBe(carol.session.topHash);
    expect(net.texts(bob)).toContain("said in carol's part");
    expect(net.texts(carol)).toContain("said in bob's part");
    // Dave and Erin each meet only the member of the other part, who is on the branch that won by now. One of the
    // two lines was sealed on the branch that lost: its commit and secret come with it, or it could never be read.
    net.partition = (a, b) => [a, b].includes(dave) && [a, b].includes(bob) || [a, b].includes(erin) && [a, b].includes(carol);
    await net.meet(dave, bob);
    await net.meet(erin, carol);
    await net.meet(dave, bob);
    await net.meet(erin, carol);
    expect(net.texts(dave)).toContain("said in bob's part");
    expect(net.texts(erin)).toContain("said in carol's part");
    for (const m of [bob, carol, dave, erin]) expect(m.session.topHash, m.name).toBe(bob.session.topHash);
  });

  it("two members admitting at once is a race everyone settles the same way, whatever the order", async () => {
    const net = new Net();
    const alice = net.create("alice");
    const bob = await net.admit(alice, "bob"), carol = await net.admit(alice, "carol");
    await net.meet(bob, carol);
    // Bob and Carol cannot hear each other; each lets someone in, and each newcomer talks.
    const left = new Set([bob]);
    net.partition = (a, b) => left.has(a) === left.has(b);
    alice.online = false;
    const dave = await net.admit(bob, "dave"); left.add(dave);
    const erin = await net.admit(carol, "erin");
    await say(net, dave, "dave in the race");
    await say(net, erin, "erin in the race");
    const daveAt = dave.session.topHash, erinAt = erin.session.topHash;
    expect(daveAt).not.toBe(erinAt);
    // They meet: the branch whose first commit has the lower hash wins, on both sides.
    net.partition = null;
    await net.meet(bob, carol);
    await net.meet(bob, dave); await net.meet(carol, erin); await net.meet(bob, erin); await net.meet(carol, dave);
    const winner = daveAt < erinAt ? daveAt : erinAt;
    for (const m of [bob, carol, dave, erin]) expect(m.session.topHash).toBe(winner);
    const [won, lost] = daveAt < erinAt ? [dave, erin] : [erin, dave];
    expect(won.session.status).toBe("active");
    expect(lost.session.status).toBe("lost");
    expect(bob.session.roster.map(([k]) => k)).not.toContain(lost.session.myKey);
    // What the losing newcomer said is still readable by the members who could derive its epoch.
    for (const m of [bob, carol]) expect(net.texts(m)).toEqual(expect.arrayContaining(["dave in the race", "erin in the race"]));
    // Alice, the admin, back: follows the same branch.
    alice.online = true;
    await net.meet(alice, bob);
    expect(alice.session.topHash).toBe(winner);
    // The loser is let in again, on top of the winner, and is a member again.
    const again = await bob.session.admit(lost.session.myKey);
    void again;
    await net.settle();
    expect(bob.session.roster.map(([k]) => k)).toContain(lost.session.myKey);
  });

  it("two commits by the admin after the same commit fork the group", async () => {
    const net = new Net();
    const alice = net.create("alice");
    const bob = await net.admit(alice, "bob");
    await net.meet(alice, bob);
    const parent = alice.session.top, parentRoster = alice.session.roster;
    // The admin signs a second, different commit after the same parent (as a second device would).
    const seed = identityFromSeedB64(alice.seedB64).seed;
    const base = { v: 2 as const, g: parent.g, e: parent.e + 1, p: communityCommitHash(parent), ts: 2, by: alice.session.myKey };
    const r1 = communityRoster(parentRoster, { ...base, k: "rotate" })!;
    const d1 = { ...base, k: "rotate" as const, m: rosterHash(r1) };
    const c1 = signCommunity({ ...d1, c: confirmationTag(epochKeys(newEpochSecret(), parent.g, d1.e).confirm, communityUntaggedHash(d1)) }, seed);
    await alice.session.rotate();
    await net.settle();
    await bob.session.handle(alice.session.myKey, { t: "group-commit", v: 2, g: parent.g, commit: clone(c1) });
    expect(bob.session.status).toBe("forked");
    expect(bob.session.state.statusReason).toMatch(/admin signed two different changes/);
  });

  it("a commit whose parent is not here waits only when the admin signed it, and for a while; one that came before its parent is still placed", async () => {
    const net = new Net();
    let now = 1_800_000_000_000;
    net.now = () => now;
    const alice = net.create("alice");
    const bob = await net.admit(alice, "bob");
    const carol = await net.admit(alice, "carol");
    await net.meet(alice, bob); await net.meet(alice, carol);
    expect(bob.session.needsCatchUp).toBe(false);
    const top = bob.session.top, roster = bob.session.roster;
    const hash = (i: number) => i.toString(16).padStart(64, "0");
    // A member's commits after parents nobody has: with no signature, then signed by that member.
    const signed = (i: number) => ({ ...forge(carol, top, roster, { k: "add", s: createIdentity().pubKeyZ32 }).commit, p: hash(i) });
    const carolSeed = identityFromSeedB64(carol.seedB64).seed;
    for (let i = 0; i < COMMUNITY_LIMITS.pendingCommits; i++) {
      expect(await bob.session.handle(carol.session.myKey, commitFrame(signed(i)))).toBe(false);
      expect(await bob.session.handle(carol.session.myKey, commitFrame(signCommunity(signed(i + 1000), carolSeed)))).toBe(false);
    }
    expect(bob.session.needsCatchUp).toBe(false);
    // Two real commits by the admin, the second one first: it waits, and is placed when its parent comes.
    const first = forge(alice, top, roster, { k: "add", s: createIdentity().pubKeyZ32 });
    const second = forge(alice, first.commit, first.roster, { k: "add", s: createIdentity().pubKeyZ32 }, 5, { parent: first.secret });
    expect(await bob.session.handle(alice.session.myKey, commitFrame(second.commit))).toBe(false);
    expect(bob.session.needsCatchUp).toBe(true);
    expect(await bob.session.handle(alice.session.myKey, commitFrame(first.commit))).toBe(true);
    expect(bob.session.topHash).toBe(communityCommitHash(second.commit));
    await net.settle();
    // One whose parent never comes stops waiting after a while; more than there are places for, the oldest go.
    const aliceSeed = identityFromSeedB64(alice.seedB64).seed;
    const lost = (i: number) => signCommunity({ ...forge(alice, second.commit, second.roster, { k: "rotate" }).commit, p: hash(i) }, aliceSeed);
    for (let i = 0; i < COMMUNITY_LIMITS.pendingCommits; i++) await bob.session.handle(alice.session.myKey, commitFrame(lost(i + 2000)));
    const third = forge(alice, second.commit, second.roster, { k: "add", s: createIdentity().pubKeyZ32 }, 5, { parent: second.secret });
    const fourth = forge(alice, third.commit, third.roster, { k: "add", s: createIdentity().pubKeyZ32 }, 5, { parent: third.secret });
    await bob.session.handle(alice.session.myKey, commitFrame(fourth.commit));
    await bob.session.handle(alice.session.myKey, commitFrame(third.commit));
    expect(bob.session.topHash).toBe(communityCommitHash(fourth.commit));
    now += COMMUNITY_LIMITS.pendingMs - 1;
    await bob.session.handle(alice.session.myKey, commitFrame(lost(3000)));
    const waiting = (bob.session as unknown as { pendingCommits: Map<string, unknown> }).pendingCommits;
    expect(waiting.size).toBe(COMMUNITY_LIMITS.pendingCommits);
    now += 1;
    expect(bob.session.needsCatchUp).toBe(true);
    expect([...waiting.keys()]).toEqual([hash(3000) + ":" + String(second.commit.e + 1)]);
    now += COMMUNITY_LIMITS.pendingMs - 1;
    void bob.session.needsCatchUp;
    expect(waiting.size).toBe(0);
  });

  it("a secret that came before its commit is kept when others came for commits that never do", async () => {
    const net = new Net();
    const alice = net.create("alice");
    const bob = await net.admit(alice, "bob");
    const carol = await net.admit(alice, "carol");
    await net.meet(alice, bob); await net.meet(alice, carol);
    // What Alice says at a rotation, held back from Bob.
    const held: unknown[] = [];
    const handle = bob.session.handle.bind(bob.session);
    bob.session.handle = async (_from, frame) => { held.push(frame); return false; };
    await alice.session.rotate();
    await net.settle();
    bob.session.handle = handle;
    const secrets = held.filter(f => ["group-secret", "group-secrets"].includes((f as { t: string }).t));
    const commits = held.filter(f => (f as { t: string }).t === "group-commit");
    expect(secrets.length).toBeGreaterThan(0);
    expect(commits.length).toBe(1);
    const sealed = { e: "A".repeat(43), n: "A".repeat(32), c: "A".repeat(64) };
    const junk = (i: number) => ({ t: "group-secret", v: 2, g: bob.session.id, to: bob.session.myKey, h: i.toString(16).padStart(64, "0"), s: sealed });
    for (let i = 0; i < COMMUNITY_LIMITS.pendingSecrets; i++) await bob.session.handle(carol.session.myKey, junk(i));
    for (const frame of secrets) await bob.session.handle(alice.session.myKey, frame);
    for (let i = 0; i < COMMUNITY_LIMITS.pendingSecrets - 1; i++) await bob.session.handle(carol.session.myKey, junk(i + 100));
    await bob.session.handle(alice.session.myKey, commits[0]);
    expect(bob.session.topHash).toBe(alice.session.topHash);
    expect(bob.session.needsCatchUp).toBe(false);
  });

  it("a shorter branch parting long ago is not followed; a longer one is, however far back it parts", async () => {
    const net = new Net();
    const alice = net.create("alice");
    const bob = await net.admit(alice, "bob");
    await net.meet(alice, bob);
    // Bob is cut off; Alice rotates many times meanwhile, and Bob lets someone in on his own.
    bob.online = false;
    for (let i = 0; i <= COMMUNITY_LIMITS.window + 4; i++) await alice.session.rotate();
    await net.settle();
    bob.online = true;
    alice.online = false;
    const carol = await net.admit(bob, "carol");
    const bobBranch = bob.session.topHash;
    // Alice, on the longer branch, does not follow Bob's shorter one…
    alice.online = true;
    await alice.session.handle(bob.session.myKey, { t: "group-commit", v: 2, g: alice.session.id, commit: clone(bob.session.top) });
    await net.settle();
    expect(alice.session.epoch).toBe(COMMUNITY_LIMITS.window + 6);
    // …and Bob, meeting her, follows hers however far back they part: his admission of Carol lost.
    await net.meet(alice, bob);
    expect(bob.session.topHash).toBe(alice.session.topHash);
    expect(bob.session.topHash).not.toBe(bobBranch);
    expect(bob.session.roster.map(([k]) => k)).not.toContain(carol.session.myKey);
    await net.meet(bob, carol);
    expect(carol.session.status).toBe("lost");
    expect(bob.session.canSend).toBe(true);
  });

  it("a replaced link admits nobody, and its new seed reaches every member", async () => {
    const net = new Net();
    const alice = net.create("alice");
    const bob = await net.admit(alice, "bob");
    await net.meet(alice, bob);
    const old = { g: alice.session.id, host: alice.session.entryKey };
    const fresh = await alice.session.replaceLink();
    await net.settle();
    expect(bob.session.entryKey).toBe(fresh);
    expect(bob.session.state.entry.seedB64).toBe(alice.session.state.entry.seedB64);
    // A welcome for someone who came with the old link does not hold.
    await expect(net.admit(bob, "carol", old)).rejects.toThrow(/replaced or turned off/);
    // Bob, holding the new seed, can let people in with the new link.
    const dave = await net.admit(bob, "dave");
    expect(dave.session.roster).toHaveLength(4);
  });

  it("a replaced link is saved once, the new entry key in the same write as the link commit, and a restart keeps both", async () => {
    const net = new Net();
    const alice = net.create("alice");
    const bob = await net.admit(alice, "bob");
    await net.meet(alice, bob);
    const before = net.saves.get("alice") ?? 0;
    const fresh = await alice.session.replaceLink();
    const seed = alice.session.state.entry.seedB64;
    // The admin's state is the whole chain and the secrets: one write for the reset, not one for the commit and one for the key.
    expect((net.saves.get("alice") ?? 0) - before).toBe(1);
    expect(alice.saved.entry).toEqual({ key: fresh, seedB64: seed });
    expect(alice.saved.chain.at(-1)).toMatchObject({ k: "link", x: fresh });
    await net.settle();
    await net.restart(alice);
    expect(alice.session.entryKey).toBe(fresh);
    expect(alice.session.state.entry.seedB64).toBe(seed);
    // The restarted admin still answers the new link.
    const carol = await net.admit(alice, "carol");
    expect(carol.session.roster).toHaveLength(3);
  });

  it("messages go to everyone, and a restart keeps the branch, the secrets and the store", async () => {
    const net = new Net();
    const alice = net.create("alice");
    const members = [alice];
    for (let i = 0; i < 6; i++) members.push(await net.admit(members[i % members.length], `m${i}`));
    for (const m of members) await say(net, m, `hi from ${m.name}`);
    for (const m of members) expect(new Set(net.texts(m)).size).toBe(members.length);
    await net.restart(members[3]);
    expect(members[3].session.topHash).toBe(alice.session.topHash);
    expect(members[3].session.state.store.length).toBeGreaterThan(0);
    await say(net, members[3], "after restart");
    expect(net.texts(alice)).toContain("after restart");
    expect(shortHash(alice.session.topHash)).toHaveLength(16);
  });

  it("what a member wrote before it heard of a newcomer is carried by that newcomer to the members it was written for", async () => {
    const net = new Net();
    const alice = net.create("alice");
    const bob = await net.admit(alice, "bob");
    // Bob is in and writes at once: no edge is up yet, so nobody hears it, nor does he hear that Carol is let in.
    net.partition = (a, b) => a !== bob && b !== bob;
    expect("id" in await bob.session.sendText("first words", "bob")).toBe(true);
    await net.settle();
    const carol = await net.admit(alice, "carol");
    expect(bob.session.roster).toHaveLength(2);
    // The member Bob reaches first is Carol (his hub), who was not in the group when he wrote.
    net.partition = (a, b) => !(a === bob && b === alice) && !(a === alice && b === bob);
    await net.meet(bob, carol);
    expect(bob.session.roster).toHaveLength(3);
    const frame = bob.session.state.store.find(f => f.s === bob.session.myKey)!;
    // Carol cannot read it and shows nothing, but keeps it (and, as a hub, passes it on: it is new to her).
    expect(net.texts(carol)).toEqual([]);
    expect(carol.session.state.store.some(f => f.s === frame.s && f.e === frame.e && f.n === frame.n)).toBe(true);
    // A second copy is not new: a flood among hubs stops here.
    expect(await carol.session.handle(bob.session.myKey, clone(frame))).toBe(false);
    // Alice, who was in the group when Bob wrote, gets it from Carol.
    await net.meet(carol, alice);
    expect(net.texts(alice)).toEqual(["first words"]);
    // Carol hands on only what its author gave her to carry: nothing a newcomer cannot read goes to it from anyone else.
    const dave = await net.admit(alice, "dave");
    const before = net.log.length;
    await net.meet(dave, carol);
    expect(net.log.slice(before).filter(f => f.to === "dave" && f.t === "group-msg")).toHaveLength(0);
    expect(net.texts(dave)).toEqual([]);
  });

  it("what a member wrote while behind is said again, once, for the members let in before it wrote", async () => {
    const net = new Net();
    let now = Date.now();
    net.now = () => now;
    const alice = net.create("alice");
    const bob = await net.admit(alice, "bob");
    await net.meet(alice, bob);
    // Bob's app loses its edges; meanwhile Carol and Dave are let in, and Bob, who has not heard, writes.
    net.partition = (a, b) => a !== bob && b !== bob;
    const carol = await net.admit(alice, "carol"), dave = await net.admit(alice, "dave");
    await net.meet(alice, carol); await net.meet(alice, dave);
    expect("id" in await bob.session.sendText("still there?", "bob")).toBe(true);
    await net.settle();
    expect(bob.session.roster).toHaveLength(2);
    // Bob reaches Carol: she carries his frame to Alice, who reads it, but she cannot read it herself, nor can Dave.
    net.partition = null;
    await net.meet(bob, carol); await net.meet(carol, alice); await net.meet(alice, dave);
    expect(bob.session.roster).toHaveLength(4);
    expect(net.texts(alice)).toEqual(["still there?"]);
    expect(net.texts(carol)).toEqual([]);
    // Bob has caught up and the chain has settled: he says it again under the newest commit, for everyone.
    await bob.session.reseal(); await net.settle();
    expect(net.texts(carol)).toEqual([]);
    now += 6_000;
    await bob.session.reseal(); await net.settle();
    expect(net.texts(carol)).toEqual(["still there?"]);
    expect(net.texts(dave)).toEqual(["still there?"]);
    // One message, by the first frame's identity: Alice, who read the first, does not show it twice.
    expect(net.texts(alice)).toEqual(["still there?"]);
    const ids = [alice, carol, dave].map(m => m.messages.find(x => x.text === "still there?")!.id);
    expect(new Set(ids).size).toBe(1);
    expect(ids[0].split(":")[1]).toBe(String(bob.session.state.store.find(f => f.s === bob.session.myKey)!.e));
    // Once: a later look says nothing again.
    const sent = net.log.filter(f => f.from === "bob" && f.t === "group-msg").length;
    now += 6_000;
    await bob.session.reseal(); await net.settle();
    expect(net.log.filter(f => f.from === "bob" && f.t === "group-msg").length).toBe(sent);
    // Erin, let in after Bob wrote, is not handed it.
    const erin = await net.admit(alice, "erin");
    await net.meet(erin, alice); await net.meet(erin, bob); await net.meet(erin, carol);
    expect(net.texts(erin)).toEqual([]);
  });

  it("what a member wrote while behind is never said again where a member let in after it could open it", async () => {
    const net = new Net();
    let now = Date.now();
    net.now = () => now;
    const alice = net.create("alice");
    const link = { g: alice.session.id, host: alice.session.entryKey };
    const bob = await net.admit(alice, "bob", link, now);
    await net.meet(alice, bob);
    // Bob's app loses its edges; Carol is let in, Bob writes, then Erin is let in, before Bob is back.
    net.partition = (a, b) => a !== bob && b !== bob;
    const carol = await net.admit(alice, "carol", link, now + 1_000);
    await net.meet(alice, carol);
    expect("id" in await bob.session.sendText("before erin", "bob", now + 2_000)).toBe(true);
    await net.settle();
    const erin = await net.admit(alice, "erin", link, now + 3_000);
    await net.meet(alice, erin); await net.meet(carol, erin);
    net.partition = null;
    await net.meet(bob, alice); await net.meet(bob, carol); await net.meet(bob, erin);
    expect(bob.session.roster).toHaveLength(4);
    now += 10_000;
    await bob.session.reseal(); await net.settle();
    now += 10_000;
    await bob.session.reseal(); await net.settle();
    await net.meet(erin, alice); await net.meet(erin, carol); await net.meet(erin, bob);
    // Erin was not in the group when Bob wrote: she never reads it (Carol, who was, waits for it as before).
    expect(net.texts(erin)).toEqual([]);
    expect(net.texts(alice)).toEqual(["before erin"]);
  });

  it("answers one member's syncs a few times a minute, not every one", async () => {
    const net = new Net();
    let now = Date.now();
    net.now = () => now;
    const alice = net.create("alice");
    const bob = await net.admit(alice, "bob");
    await net.meet(alice, bob);
    for (const text of ["a", "b", "c"]) await say(net, alice, text);
    now += 61_000;
    const answers = () => net.log.filter(f => f.from === "alice" && f.to === "bob" && f.t === "group-msg").length;
    const before = answers();
    // Only Alice's side speaks: Bob's own syncs back would count too.
    net.partition = (from, to) => !(from === bob && to === alice);
    // A sync that claims to have nothing: every answer carries Alice's store again.
    const empty = () => ({ ...clone(bob.session.syncFrame()), have: {} });
    for (let i = 0; i < 50; i++) await alice.session.handle(bob.session.myKey, empty());
    await net.settle();
    expect((answers() - before) / 3).toBe(COMMUNITY_LIMITS.syncAnswers);
    now += 61_000;
    await alice.session.handle(bob.session.myKey, empty()); await net.settle();
    expect((answers() - before) / 3).toBe(COMMUNITY_LIMITS.syncAnswers + 1);
  });
});

describe("community admin changes are final", { timeout: 60_000 }, () => {
  /** Alice (admin), Bob and Carol (honest), Mallory; everyone has met. */
  async function group() {
    const net = new Net();
    const alice = net.create("alice");
    const bob = await net.admit(alice, "bob"), carol = await net.admit(alice, "carol"), mallory = await net.admit(bob, "mallory");
    for (const [a, b] of [[alice, bob], [alice, carol], [alice, mallory], [bob, carol]] as const) await net.meet(a, b);
    return { net, alice, bob, carol, mallory };
  }

  const changes = {
    remove: (alice: Member, mallory: Member) => alice.session.remove(mallory.session.myKey),
    link: (alice: Member) => alice.session.replaceLink(true),
    rotate: (alice: Member) => alice.session.rotate(),
    role: (alice: Member, _mallory: Member, bob: Member) => alice.session.transferAdmin(bob.session.myKey),
  } as const;

  for (const [kind, change] of Object.entries(changes)) {
    it(`a longer branch of admissions from before a ${kind} does not undo it`, async () => {
      const { net, alice, bob, carol, mallory } = await group();
      const before = alice.session.top, beforeRoster = alice.session.roster;
      await change(alice, mallory, bob);
      await net.settle();
      const adminTip = alice.session.topHash, adminRoster = alice.session.roster, adminEntry = alice.session.entryKey;
      expect(alice.session.top.k).toBe(kind);
      // Mallory, from the commit before the change, signs more admissions than the admin made commits since.
      const branch = addBranch(mallory, before, beforeRoster, 4);
      for (const commit of branch) for (const m of [bob, carol]) await m.session.handle(mallory.session.myKey, commitFrame(commit));
      await net.settle();
      for (const m of [alice, bob, carol]) {
        expect(m.session.topHash).toBe(adminTip);
        expect(m.session.roster).toEqual(adminRoster);
        expect(m.session.entryKey).toBe(adminEntry);
        expect(m.session.status).toBe("active");
      }
      if (kind === "remove") {
        expect(bob.session.roster.map(([k]) => k)).not.toContain(mallory.session.myKey);
        await say(net, bob, "after mallory");
        expect(net.texts(carol)).toContain("after mallory");
        expect(net.texts(mallory)).not.toContain("after mallory");
      }
      if (kind === "role") expect(carol.session.admin).toBe(bob.session.myKey);
    });
  }

  it("a removed member's branch is not kept or passed on; one from a member still in is kept, never followed", async () => {
    const { net, alice, bob, carol, mallory } = await group();
    const before = alice.session.top, beforeRoster = alice.session.roster;
    await alice.session.remove(mallory.session.myKey);
    await net.settle();
    const adminTip = bob.session.topHash;
    // Mallory's own branch, even relayed by a hub: nothing to relay, nothing kept.
    const theirs = addBranch(mallory, before, beforeRoster, 3);
    expect(await bob.session.handle(carol.session.myKey, commitFrame(theirs[0]))).toBe(false);
    expect(bob.session.state.side).toHaveLength(0);
    // Carol, still a member, doing the same: kept (as any losing branch is) and relayed, not followed.
    const hers = addBranch(carol, before, beforeRoster, 3);
    for (const commit of hers) expect(await bob.session.handle(carol.session.myKey, commitFrame(commit))).toBe(true);
    expect(bob.session.topHash).toBe(adminTip);
    expect(bob.session.state.side).toHaveLength(3);
  });

  it("losing branches kept, however many, never push out the secrets of the branch followed", async () => {
    // One member's branches are capped (`sideTips`, `sideCommits`); many members together can still keep more than
    // `secrets`. Lifted here, so one member stands for them all.
    const limits = COMMUNITY_LIMITS as unknown as { sideTips: number; sideCommits: number };
    const kept = { sideTips: limits.sideTips, sideCommits: limits.sideCommits };
    limits.sideTips = limits.sideCommits = COMMUNITY_LIMITS.side;
    onTestFinished(() => { Object.assign(limits, kept); });
    const { net, alice, bob, carol, mallory } = await group();
    const tip = alice.session.top, tipRoster = alice.session.roster;
    // Mallory signs more admissions after the tip than secrets are kept, each a branch of its own.
    const flood = Array.from({ length: COMMUNITY_LIMITS.secrets + 4 }, () => forge(mallory, tip, tipRoster, { k: "add", s: createIdentity().pubKeyZ32 }).commit);
    for (const commit of flood) for (const m of [alice, bob, carol]) await m.session.handle(mallory.session.myKey, commitFrame(commit));
    await net.settle();
    for (const m of [alice, bob, carol]) {
      // One of them may be followed (it is as long as the others): every member the same one.
      expect(m.session.topHash).toBe(alice.session.topHash);
      expect(m.session.state.side.length).toBeGreaterThan(COMMUNITY_LIMITS.secrets - COMMUNITY_LIMITS.window);
      expect(m.session.canSend).toBe(true);
    }
    await say(net, bob, "after the flood");
    expect(net.texts(carol)).toContain("after the flood");
    // And past the admin's next commit.
    await alice.session.rotate();
    await net.settle();
    await say(net, carol, "after the rotation");
    expect(net.texts(bob)).toContain("after the rotation");
    for (const m of [alice, bob, carol]) expect(m.session.state.secrets[alice.session.topHash]).toBeDefined();
  });

  it("a member away through the change who hears the longer branch first ends on the admin's", async () => {
    const { net, alice, bob, carol, mallory } = await group();
    const before = alice.session.top, beforeRoster = alice.session.roster, beforeSecret = fromBase64Url(mallory.session.state.secrets[alice.session.topHash]);
    carol.online = false;
    await alice.session.remove(mallory.session.myKey);
    await net.settle();
    // Carol, back, hears Mallory's branch first: nothing on her side says it drops anything, so she follows it…
    carol.online = true;
    const branch = addBranch(mallory, before, beforeRoster, 4, beforeSecret);
    for (const commit of branch) await carol.session.handle(mallory.session.myKey, commitFrame(commit));
    expect(carol.session.topHash).toBe(communityCommitHash(branch[3]));
    // …until she meets a member on the admin's: then she follows it, and Mallory is out.
    await net.meet(carol, bob);
    expect(carol.session.topHash).toBe(alice.session.topHash);
    expect(carol.session.roster.map(([k]) => k)).not.toContain(mallory.session.myKey);
    expect(carol.session.canSend).toBe(true);
    await say(net, carol, "back");
    expect(net.texts(alice)).toContain("back");
  });

  it("an admin change beats an admission of the same length, whatever the hashes", async () => {
    const { net, alice, bob, carol } = await group();
    const before = alice.session.top, beforeRoster = alice.session.roster;
    // Bob and the admin commit after the same commit, each unaware of the other.
    const bobs = forge(bob, before, beforeRoster, { k: "add", s: createIdentity().pubKeyZ32 }).commit;
    alice.online = false;
    await carol.session.handle(bob.session.myKey, commitFrame(bobs));
    await bob.session.handle(carol.session.myKey, commitFrame(bobs));
    expect(carol.session.topHash).toBe(communityCommitHash(bobs));
    alice.online = true;
    await alice.session.rotate();
    await net.settle();
    for (const m of [alice, bob, carol]) expect(m.session.top.k).toBe("rotate");
    expect(bob.session.topHash).toBe(alice.session.topHash);
  });

  it("an admin who handed the role on and signs another history from before is refused; the group goes on", async () => {
    const { net, alice, bob, carol, mallory } = await group();
    const before = alice.session.top, beforeRoster = alice.session.roster;
    await alice.session.transferAdmin(bob.session.myKey);
    await net.settle();
    await bob.session.remove(mallory.session.myKey);
    await net.settle();
    expect(carol.session.admin).toBe(bob.session.myKey);
    // Alice, admin before the hand-over, signs a rotation on another branch from there: a stale branch, not kept.
    const race = forge(carol, before, beforeRoster, { k: "add", s: createIdentity().pubKeyZ32 });
    const other = forge(alice, race.commit, race.roster, { k: "rotate" }).commit;
    expect(await carol.session.handle(bob.session.myKey, commitFrame(race.commit))).toBe(true);
    expect(carol.session.status).toBe("active");
    expect(await carol.session.handle(alice.session.myKey, commitFrame(other))).toBe(false);
    expect(carol.session.status).toBe("active");
    expect(carol.session.state.side.map(communityCommitHash)).not.toContain(communityCommitHash(other));
    await say(net, carol, "still here");
    expect(net.texts(bob)).toContain("still here");
  });

  it("a former admin, removed, cannot halt the group with a second commit after one it signed as admin", async () => {
    const { net, alice, bob, carol } = await group();
    const genesis = carol.session.state.chain[0], genesisRoster = communityRoster(null, genesis)!;
    const beforeHandOver = alice.session.top, beforeRoster = alice.session.roster;
    await alice.session.transferAdmin(bob.session.myKey);
    await net.settle();
    await bob.session.remove(alice.session.myKey);
    await net.settle();
    expect(carol.session.wasRemoved(alice.session.myKey)).toBe(true);
    // After the commit before its hand-over, and after the genesis: each its second commit there, on an edge no commit names.
    const stranger = createIdentity().pubKeyZ32;
    for (const [parent, roster] of [[beforeHandOver, beforeRoster], [genesis, genesisRoster]] as const) {
      const second = forge(alice, parent, roster, { k: "add", s: createIdentity().pubKeyZ32 }).commit;
      expect(await carol.session.handle(stranger, commitFrame(second))).toBe(false);
      expect(carol.session.status).toBe("active");
    }
    await say(net, bob, "after alice");
    expect(net.texts(carol)).toContain("after alice");
    await net.restart(carol);
    expect(carol.session.status).toBe("active");
    expect(carol.session.isMember).toBe(true);
  });

  it("a stored branch from before the fix that dropped an admin change is dropped in turn", async () => {
    const { net, alice, bob, mallory } = await group();
    const before = alice.session.top, beforeRoster = alice.session.roster;
    await alice.session.remove(mallory.session.myKey);
    await net.settle();
    const adminTip = alice.session.topHash;
    // Bob, under the old rule, followed Mallory's longer branch and kept the admin's removal off it.
    const branch = addBranch(mallory, before, beforeRoster, 3);
    const state = clone(bob.saved);
    const removal = state.chain.pop()!;
    state.chain.push(...clone(branch));
    state.side = [removal];
    state.seqH = communityCommitHash(branch[2]);
    bob.saved = state;
    // Restarted on this version, he follows the admin's branch again.
    await net.restart(bob);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(bob.session.topHash).toBe(adminTip);
    expect(bob.session.status).toBe("active");
    expect(bob.session.roster.map(([k]) => k)).not.toContain(mallory.session.myKey);
  });
});

describe("a member removed while it was away is told when it is back (farewell)", () => {
  it("is handed the commits up to the one that took it out, and nothing after; then it is removed", async () => {
    const net = new Net();
    const alice = net.create("alice");
    const bob = await net.admit(alice, "bob"), carol = await net.admit(alice, "carol");
    await net.meet(alice, bob); await net.meet(alice, carol); await net.meet(bob, carol);
    carol.online = false;
    // While Carol is away: someone joins, Carol is removed, the link is replaced, someone else joins.
    const dave = await net.admit(bob, "dave");
    await net.meet(alice, dave);
    await alice.session.remove(carol.session.myKey);
    await net.settle();
    const entry = await alice.session.replaceLink();
    await net.settle();
    await net.admit(alice, "erin");
    await net.settle();
    const chain = bob.session.state.chain, out = chain.findIndex(c => c.k === "remove" && c.s === carol.session.myKey);
    expect(chain.length).toBe(out + 3);

    // A member, and whoever is not out, gets nothing this way.
    expect(bob.session.farewell(dave.session.myKey, dave.session.syncFrame())).toEqual([]);
    expect(bob.session.farewell(createIdentity().pubKeyZ32, {})).toEqual([]);
    // Carol says where she is: the admission she missed and her removal, in order, with nothing else.
    const frames = bob.session.farewell(carol.session.myKey, carol.session.syncFrame());
    expect(frames.map(f => f.commit.k)).toEqual(["add", "remove"]);
    expect(frames.every(f => f.t === "group-commit" && Object.keys(f).sort().join() === "commit,g,t,v")).toBe(true);
    expect(frames.some(f => f.commit.x === entry)).toBe(false);
    // Whatever she says about where she is (a tip nobody knows, no locator), never past her removal.
    const blind = bob.session.farewell(carol.session.myKey, { h: "f".repeat(64) });
    expect(blind[blind.length - 1].commit).toEqual(chain[out]);
    expect(blind.length).toBe(out + 1);

    carol.online = true;
    for (const frame of frames) await carol.session.handle(bob.session.myKey, clone(frame));
    expect(carol.session.status).toBe("removed");
    expect(carol.session.canSend).toBe(false);
    expect(carol.session.state.chain).toHaveLength(out + 1);
    expect(carol.session.entryKey).not.toBe(entry);
    expect(await carol.session.sendText("anyone?")).toEqual({ error: "You were removed from this group" });
    // Told once: she holds the commit, there is nothing more to hand her.
    expect(bob.session.farewell(carol.session.myKey, { h: carol.session.topHash })).toEqual([]);
    // Someone out says nothing for others either.
    expect(carol.session.farewell(dave.session.myKey, {})).toEqual([]);
  });
});

describe("a key let in only on a branch that lost", () => {
  /** A key that only records what reaches it. */
  function listener(net: Net, name: string): { key: string; got: CommunityFrame[] } {
    const key = createIdentity().pubKeyZ32, got: CommunityFrame[] = [];
    const session = { myKey: key, handle: async (_from: string, frame: CommunityFrame) => { got.push(frame); return false; } } as unknown as CommunitySession;
    net.members.set(name, { name, session, saved: null as unknown as CommunityState, messages: [], online: true, seedB64: "" });
    return { key, got };
  }

  it("is no member once its branch cannot win: told the commits that make it lose, never a later link", async () => {
    const net = new Net();
    const alice = net.create("alice");
    const bob = await net.admit(alice, "bob"), carol = await net.admit(alice, "carol");
    await net.admit(alice, "dave");
    await net.meet(alice, bob); await net.meet(alice, carol); await net.meet(bob, carol);
    // Bob signs the admission of a key of his own two commits behind the tip: a shorter branch, kept by everyone.
    const chain = alice.session.state.chain, at = chain.length - 3;
    const parentRoster = chain.slice(0, at + 1).reduce<Roster | null>((r, c) => communityRoster(r, c, true), null)!;
    const hidden = listener(net, "hidden");
    const planted = forge(bob, chain[at], parentRoster, { k: "add", s: hidden.key }).commit;
    for (const m of [alice, carol]) await m.session.handle(bob.session.myKey, commitFrame(planted));
    await net.settle();
    for (const m of [alice, carol]) {
      expect(m.session.state.side.map(c => communityCommitHash(c))).toContain(communityCommitHash(planted));
      expect(m.session.roster.map(([k]) => k)).not.toContain(hidden.key);
      // While its branch could still grow past the main one, it is heard as the race it may be.
      expect(m.session.isRecentMember(hidden.key)).toBe(true);
    }
    // The admin removes Bob and replaces the link to keep him out.
    await alice.session.remove(bob.session.myKey);
    await net.settle();
    const entry = await alice.session.replaceLink();
    await net.settle();
    for (const m of [alice, carol]) {
      expect(m.session.wasRemoved(bob.session.myKey)).toBe(true);
      expect(m.session.isRecentMember(hidden.key)).toBe(false);
    }
    // The planted key says where it is: the main branch's commits from where its branch parts up to the one that makes
    // it lose, and nothing more (no secret, no frame, not the link that keeps Bob out).
    const sync = { t: "group-sync", v: 2, g: alice.session.id, e: planted.e, h: communityCommitHash(planted), loc: [planted.p] };
    for (const m of [alice, carol]) {
      hidden.got.length = 0;
      await m.session.handle(hidden.key, clone(sync));
      await net.settle();
      expect(hidden.got.length).toBeGreaterThan(0);
      expect(hidden.got.every(f => f.t === "group-commit")).toBe(true);
      const commits = hidden.got.map(f => (f as { commit: CommunityCommit }).commit);
      expect(commits).toEqual(m.session.state.chain.slice(at + 1, at + 1 + commits.length));
      expect(commits.some(c => c.k === "link")).toBe(false);
      expect(JSON.stringify(hidden.got)).not.toContain(entry);
    }
    // A key no branch names is answered nothing.
    const stranger = listener(net, "stranger");
    await alice.session.handle(stranger.key, clone(sync));
    await net.settle();
    expect(stranger.got).toEqual([]);
  });

  it("a member let in on a branch that lost to a new link asks again at the link it came by", async () => {
    const net = new Net();
    const alice = net.create("alice");
    const bob = await net.admit(alice, "bob");
    await net.meet(alice, bob);
    const old = alice.session.entryKey;
    // Alice replaces the link while Bob, cut off, lets Carol in by the old one.
    bob.online = false;
    const entry = await alice.session.replaceLink();
    await net.settle();
    bob.online = true; alice.online = false;
    const carol = await net.admit(bob, "carol");
    alice.online = true;
    await net.meet(alice, bob);
    expect(bob.session.topHash).toBe(alice.session.topHash);
    // The link commit is what makes her admission lose, and it carries the new link: no member sends it to her, so
    // nothing she holds names the new link, and she is not told she lost.
    await net.meet(bob, carol);
    await net.meet(alice, carol);
    expect(JSON.stringify(carol.session.state)).not.toContain(entry);
    expect(carol.session.state.chain.some(c => c.k === "link")).toBe(false);
    expect(carol.session.status).toBe("active");
    expect(carol.session.entryKey).toBe(old);
    expect(carol.session.lostEntryKey).toBe(old);
  });

  it("is heard no more once a member knows its admission lost, as one removed: neither shown nor handed on", async () => {
    const net = new Net();
    const alice = net.create("alice");
    const bob = await net.admit(alice, "bob");
    await net.meet(alice, bob);
    // Alice replaces the link while Bob, cut off, lets Carol in by the old one; Carol speaks on that branch.
    bob.online = false;
    await alice.session.replaceLink();
    await net.settle();
    bob.online = true; alice.online = false;
    const carol = await net.admit(bob, "carol");
    await say(net, carol, "before");
    expect(net.texts(bob)).toEqual(["before"]);
    alice.online = true;
    await net.meet(alice, bob);
    expect(bob.session.topHash).toBe(alice.session.topHash);
    expect(bob.session.isRecentMember(carol.session.myKey)).toBe(false);
    // Carol, not told yet (or an app that does not stop), writes again under her branch's epoch: Bob, who knows her
    // admission lost, neither shows it nor hands it on.
    const before = net.log.length;
    await say(net, carol, "after");
    expect(net.texts(bob)).toEqual(["before"]);
    expect(net.texts(alice)).toEqual([]);
    expect(net.log.slice(before).filter(f => f.from !== "carol" && f.t === "group-msg")).toEqual([]);
    // What she said while her branch could still win is not handed on either, as for one removed.
    alice.messages.length = 0;
    await net.meet(alice, bob);
    expect(net.texts(alice)).toEqual([]);
  });
});

describe("a leave ends one admission", { timeout: 60_000 }, () => {
  /** Alice's group with Bob and Carol; Carol left (Bob committed it) and was let in again. `first`: the commit of her leave. */
  async function rejoined() {
    const net = new Net();
    const alice = net.create("alice");
    const bob = await net.admit(alice, "bob"), carol = await net.admit(alice, "carol");
    await carol.session.leave();
    await net.settle();
    expect(await bob.session.commitPendingLeaves()).toBe(1);
    await net.settle();
    const first = clone(bob.session.top);
    expect(first.k).toBe("leave");
    await net.readmit(alice, carol);
    expect(bob.session.roster).toHaveLength(3);
    return { net, alice, bob, carol, first };
  }
  const leaveFrame = (g: string, c: Pick<CommunityCommit, "s" | "ls" | "ls3">) => ({ t: "group-leave", v: 2, g, s: c.s, ls: c.ls, ...(c.ls3 ? { ls3: c.ls3 } : {}) });

  it("the statement of an earlier leave does not take a member out of a later admission", async () => {
    const { net, alice, bob, carol, first } = await rejoined();
    const key = carol.session.myKey;
    expect(first.ls3).toBeDefined();
    // Alice dropped the request Bob committed once his commit took Carol out, and commits nothing.
    expect(alice.session.state.pendingLeaves).toEqual([]);
    expect(await alice.session.commitPendingLeaves()).toBe(0);
    expect(alice.session.state.pendingLeaves).toEqual([]);
    // As a request, with and without the statement of the admission it ended: no member keeps it.
    for (const request of [leaveFrame(alice.session.id, first), leaveFrame(alice.session.id, { s: first.s, ls: first.ls })]) {
      expect(await alice.session.handle(bob.session.myKey, request)).toBe(false);
      expect(alice.session.state.pendingLeaves).toEqual([]);
    }
    // As a commit a member signs by hand: no member follows it.
    for (const fields of [{ ls: first.ls }, { ls: first.ls, ls3: first.ls3 }]) {
      const again = forge(bob, alice.session.top, alice.session.roster, { k: "leave", s: key, ...fields });
      expect(await alice.session.handle(bob.session.myKey, commitFrame(again.commit))).toBe(false);
      expect(await carol.session.handle(bob.session.myKey, commitFrame(again.commit))).toBe(false);
      expect(verifyCommunityCommit(clone(again.commit), alice.session.top, alice.session.roster, alice.session.id, [...alice.session.state.chain].reverse()))
        .toHaveProperty("error", "This leave is not for the member's current admission");
    }
    await net.settle();
    for (const m of [alice, bob, carol]) expect(m.session.roster.map(([k]) => k)).toContain(key);
    expect(carol.session.status).toBe("active");
    // Nor does a member commit it from what it holds (a state from before this rule).
    bob.session.state.pendingLeaves.push({ s: first.s!, ls: first.ls! });
    expect(await bob.session.commitPendingLeaves()).toBe(0);
    expect(bob.session.roster).toHaveLength(3);
  });

  it("a member let in again leaves by itself, as many times as it is let in", async () => {
    const { net, alice, bob, carol, first } = await rejoined();
    for (let round = 0; round < 2; round++) {
      const request = await carol.session.leave();
      await net.settle();
      expect(request!.ls).toBe(first.ls);
      expect(request!.ls3).not.toBe(first.ls3);
      expect(await alice.session.commitPendingLeaves()).toBe(1);
      await net.settle();
      for (const m of [alice, bob]) { expect(m.session.top.k).toBe("leave"); expect(m.session.roster).toHaveLength(2); }
      await net.readmit(bob, carol);
      for (const m of [alice, bob, carol]) expect(m.session.roster).toHaveLength(3);
    }
    // A member who restarts replays that chain, and a newcomer is handed it.
    await net.restart(alice);
    expect(alice.session.roster).toHaveLength(3);
    const dave = await net.admit(alice, "dave");
    expect(dave.session.roster).toHaveLength(4);
  });

  it("the creator, once it handed the role on, leaves the admission its genesis gave it", async () => {
    const net = new Net();
    const alice = net.create("alice");
    const bob = await net.admit(alice, "bob");
    await alice.session.transferAdmin(bob.session.myKey);
    await net.settle();
    const request = await alice.session.leave();
    await net.settle();
    // Were its `ls` in an earlier leave, only the statement that names the genesis would count.
    const before = [...bob.session.state.chain].reverse();
    before.push({ ...before[0], k: "leave", ls: request!.ls });
    const leave = { g: alice.session.id, s: alice.session.myKey, ls: request!.ls };
    expect(leaveStands({ ...leave, ls3: request!.ls3 }, before)).toBe(true);
    expect(leaveStands(leave, before)).toBe(false);
    expect(await bob.session.commitPendingLeaves()).toBe(1);
    expect(bob.session.roster).toHaveLength(1);
  });

  it("an app from before reads the same commit: the new statement is outside its hash and signature", async () => {
    const { first } = await rejoined();
    const { ls3, ...before } = first;
    expect(ls3).toBeDefined();
    expect(communityCommitHash(before)).toBe(communityCommitHash(first));
    expect(signCommunity(before, new Uint8Array(32).fill(1)).sig).toBe(signCommunity(first, new Uint8Array(32).fill(1)).sig);
  });

  it("a first leave under the old statement alone still counts, and one whose new statement a hub dropped is taken when it comes whole", async () => {
    const { net, alice, bob, carol, first } = await rejoined();
    // Dave's app is from before: its request carries `ls` alone.
    const dave = await net.admit(alice, "dave");
    const seed = identityFromSeedB64(dave.seedB64).seed;
    dave.online = false;
    expect(await bob.session.handle(dave.session.myKey, leaveFrame(bob.session.id, { s: dave.session.myKey, ls: toBase64Url(sign(leaveStatement(bob.session.id, dave.session.myKey), seed)) }))).toBe(true);
    // The whole request takes the place of the bare one a hub from before passed on, not the other way round.
    const whole = { s: dave.session.myKey, ls: bob.session.state.pendingLeaves[0].ls, ls3: toBase64Url(sign(leaveStatement3(bob.session.id, dave.session.myKey, communityCommitHash(dave.session.state.chain.at(-1)!)), seed)) };
    expect(await bob.session.handle(alice.session.myKey, leaveFrame(bob.session.id, whole))).toBe(true);
    expect(await bob.session.handle(alice.session.myKey, leaveFrame(bob.session.id, { s: whole.s, ls: whole.ls }))).toBe(false);
    expect(bob.session.state.pendingLeaves).toEqual([whole]);
    bob.session.state.pendingLeaves = [{ s: whole.s, ls: whole.ls }];
    expect(await bob.session.commitPendingLeaves()).toBe(1);
    await net.settle();
    for (const m of [alice, bob, carol]) expect(m.session.roster).toHaveLength(3);

    // Carol's second leave, committed by Bob while Alice is away; a hub from before hands Alice the commit without `ls3`.
    alice.online = false;
    await carol.session.leave();
    await net.settle();
    expect(await bob.session.commitPendingLeaves()).toBe(1);
    const second = clone(bob.session.top);
    expect(second.ls).toBe(first.ls);
    const { ls3, ...bare } = second;
    alice.online = true;
    expect(await alice.session.handle(bob.session.myKey, commitFrame(bare as CommunityCommit))).toBe(false);
    expect(alice.session.roster).toHaveLength(3);
    expect(ls3).toBeDefined();
    expect(await alice.session.handle(bob.session.myKey, commitFrame(second))).toBe(true);
    // Its secret was sealed while she was away: the leave is followed once a catch-up brings it.
    expect(alice.session.roster).toHaveLength(3);
    await bob.session.handle(alice.session.myKey, alice.session.syncFrame());
    await net.settle();
    expect(alice.session.roster).toHaveLength(2);
  });

  it("a newcomer takes a chain from before that holds a member's second leave under the old statement", async () => {
    const admin = createIdentity(), bob = createIdentity();
    const n = toBase64Url(new Uint8Array(16).fill(9)), g = communityGroupId(admin.pubKeyZ32, n);
    const chain: CommunityCommit[] = [];
    let roster: Roster | null = null;
    const next = (fields: Partial<CommunityCommit> & Pick<CommunityCommit, "k">) => {
      const parent = chain.at(-1);
      const base = { v: 2 as const, g, e: chain.length, p: parent ? communityCommitHash(parent) : "", by: admin.pubKeyZ32, ts: 1, ...fields };
      roster = communityRoster(roster, base)!;
      const d = { ...base, m: rosterHash(roster) } as Omit<CommunityCommit, "sig" | "c">;
      chain.push(signCommunity({ ...d, c: confirmationTag(epochKeys(newEpochSecret(), g, d.e).confirm, communityUntaggedHash(d)) }, admin.seed));
    };
    const ls = toBase64Url(sign(leaveStatement(g, bob.pubKeyZ32), bob.seed));
    next({ k: "create", x: createIdentity().pubKeyZ32, n });
    for (let i = 0; i < 2; i++) { next({ k: "add", s: bob.pubKeyZ32 }); next({ k: "leave", s: bob.pubKeyZ32, ls }); }
    const verified = verifyCommunityChain(clone(chain), g) as { roster: Roster; rosters: Roster[] };
    expect(verified.roster).toEqual([[admin.pubKeyZ32, "admin"]]);
    // A member that is there takes the first of those leaves, and no longer the second.
    expect(verifyCommunityCommit(clone(chain[2]), chain[1], verified.rosters[1], g, chain.slice(0, 2).reverse())).toHaveProperty("commit");
    expect(verifyCommunityCommit(clone(chain[4]), chain[3], verified.rosters[3], g, chain.slice(0, 4).reverse())).toHaveProperty("error", "This leave is not for the member's current admission");
  });
});

describe("admissions by members while the admin is away", { timeout: 120_000 }, () => {
  /** `COMMUNITY_LIMITS.memberAdmissions`. */
  const bound = 32;
  const keys = (m: Member) => m.session.roster.map(([k]) => k);
  const madeUp = () => createIdentity().pubKeyZ32;

  it("are bounded: one past it is refused by its signer and by every member; the admin's admission opens the door again", async () => {
    const net = new Net();
    const alice = net.create("alice");
    const bob = await net.admit(alice, "bob"), mallory = await net.admit(alice, "mallory");
    await net.meet(bob, mallory);
    alice.online = false;
    for (let i = 0; i < bound; i++) await mallory.session.admit(madeUp());
    await net.settle();
    expect(bob.session.roster).toHaveLength(3 + bound);
    await expect(mallory.session.admit(madeUp())).rejects.toThrow(/admin/);
    await expect(bob.session.admit(madeUp())).rejects.toThrow(/admin/);
    // Signed by hand past the bound: no member takes it.
    const past = forge(mallory, mallory.session.top, mallory.session.roster, { k: "add", s: madeUp() }).commit;
    expect(await bob.session.handle(mallory.session.myKey, commitFrame(past))).toBe(false);
    expect(bob.session.roster).toHaveLength(3 + bound);
    // The admin back lets someone in; the members' door is open again.
    alice.online = true;
    await net.meet(alice, bob);
    await net.admit(alice, "dave");
    const erin = await net.admit(bob, "erin");
    expect(keys(alice)).toContain(erin.session.myKey);
    expect(COMMUNITY_LIMITS.memberAdmissions).toBe(bound);
  });

  it("a key a member let in that leaves soon after counts too, and the admin's admission does not clear it", async () => {
    const net = new Net();
    const alice = net.create("alice");
    const bob = await net.admit(alice, "bob"), mallory = await net.admit(alice, "mallory");
    await net.meet(bob, mallory);
    alice.online = false;
    const g = mallory.session.id;
    // Mallory lets in a key it made up, then commits that key's own leave: the roster stays as it was.
    const churn = async () => {
      const { seed, pubKeyZ32: s } = createIdentity();
      await mallory.session.admit(s);
      const h = communityCommitHash(mallory.session.top);
      mallory.session.state.pendingLeaves = [{ s, ls: toBase64Url(sign(leaveStatement(g, s), seed)), ls3: toBase64Url(sign(leaveStatement3(g, s, h), seed)) }];
      expect(await mallory.session.commitPendingLeaves()).toBe(1);
    };
    const pairs = async () => {
      let n = 0;
      for (; n < bound; n++) { try { await churn(); } catch (e) { expect(String(e)).toMatch(/admin/); break; } }
      await net.settle();
      return n;
    };
    expect(await pairs()).toBe(bound / 2);
    expect(bob.session.roster).toHaveLength(3);
    const past = forge(mallory, mallory.session.top, mallory.session.roster, { k: "add", s: madeUp() }).commit;
    expect(await bob.session.handle(mallory.session.myKey, commitFrame(past))).toBe(false);
    // The admin back lets the next ones in at the door: the leaves still count, so each admission opens the members'
    // door only for what they leave of the bound, and once as many keys left as the bound, not at all.
    alice.online = true;
    await net.meet(alice, bob); await net.meet(alice, mallory);
    let left = bound / 2, rounds = 0;
    for (let n = 1; n; rounds++) { await net.admit(alice, `door${rounds}`); left += n = await pairs(); }
    expect(left).toBe(bound);
    expect(rounds).toBeLessThan(8);
    await expect(mallory.session.admit(madeUp())).rejects.toThrow(/admin/);
    const again = forge(mallory, mallory.session.top, mallory.session.roster, { k: "add", s: madeUp() }).commit;
    expect(await bob.session.handle(mallory.session.myKey, commitFrame(again))).toBe(false);
    expect(bob.session.roster).toHaveLength(3 + rounds);
  });

  it("the people a former admin let in leaving after the hand-over do not hold the members' door", async () => {
    const net = new Net();
    const alice = net.create("alice");
    const bob = await net.admit(alice, "bob"), carol = await net.admit(alice, "carol");
    await net.meet(bob, carol);
    const g = alice.session.id;
    // Alice, the admin, lets people in at the door: as many as the bound.
    const joined: { s: string; seed: Uint8Array; h: string }[] = [];
    for (let i = 0; i < bound; i++) {
      const { seed, pubKeyZ32: s } = createIdentity();
      await alice.session.admit(s);
      joined.push({ s, seed, h: communityCommitHash(alice.session.top) });
    }
    await net.settle();
    await alice.session.transferAdmin(bob.session.myKey);
    await net.settle();
    expect(carol.session.admin).toBe(bob.session.myKey);
    // They leave (Bob, the admin now, commits their leaves).
    for (const { s, seed, h } of joined) {
      bob.session.state.pendingLeaves = [{ s, ls: toBase64Url(sign(leaveStatement(g, s), seed)), ls3: toBase64Url(sign(leaveStatement3(g, s, h), seed)) }];
      expect(await bob.session.commitPendingLeaves()).toBe(1);
    }
    await net.settle();
    expect(carol.session.roster).toHaveLength(3);
    // No member let any of them in: Carol's door is open, at her app and at every member's.
    await carol.session.admit(madeUp());
    await net.settle();
    expect(bob.session.roster).toHaveLength(4);
  });

  it("the people a member let in leaving after a hand-over still count, the new admin's own as a member included", async () => {
    const net = new Net();
    const alice = net.create("alice");
    const bob = await net.admit(alice, "bob"), carol = await net.admit(alice, "carol");
    await net.meet(bob, carol);
    const g = alice.session.id;
    // Bob, a member, lets in keys he made up: as many as the bound.
    const joined: { s: string; seed: Uint8Array; h: string }[] = [];
    for (let i = 0; i < bound; i++) {
      const { seed, pubKeyZ32: s } = createIdentity();
      await bob.session.admit(s);
      joined.push({ s, seed, h: communityCommitHash(bob.session.top) });
    }
    await net.settle();
    // Alice hands the role to Bob: the run ends there, the leaves after it still count his admissions.
    await alice.session.transferAdmin(bob.session.myKey);
    await net.settle();
    expect(carol.session.admin).toBe(bob.session.myKey);
    for (const { s, seed, h } of joined) {
      bob.session.state.pendingLeaves = [{ s, ls: toBase64Url(sign(leaveStatement(g, s), seed)), ls3: toBase64Url(sign(leaveStatement3(g, s, h), seed)) }];
      expect(await bob.session.commitPendingLeaves()).toBe(1);
    }
    await net.settle();
    expect(carol.session.roster).toHaveLength(3);
    await expect(carol.session.admit(madeUp())).rejects.toThrow(/admin/);
    const past = forge(carol, carol.session.top, carol.session.roster, { k: "add", s: madeUp() }).commit;
    expect(await alice.session.handle(carol.session.myKey, commitFrame(past))).toBe(false);
    expect(alice.session.roster).toHaveLength(3);
  });

  it("the admin removing a member takes out everyone that member let in, and whom those let in, and no one else", async () => {
    const net = new Net();
    const alice = net.create("alice");
    const bob = await net.admit(alice, "bob"), mallory = await net.admit(alice, "mallory");
    for (const [a, b] of [[alice, bob], [alice, mallory], [bob, mallory]] as const) await net.meet(a, b);
    alice.online = false;
    const carol = await net.admit(bob, "carol");
    for (let i = 0; i < 5; i++) await mallory.session.admit(madeUp());
    const sock = await net.admit(mallory, "sock");
    for (let i = 0; i < 3; i++) await sock.session.admit(madeUp());
    await net.settle();
    expect(bob.session.roster).toHaveLength(4 + 5 + 1 + 3);
    alice.online = true;
    await net.meet(alice, bob);
    const before = alice.session.epoch;
    await alice.session.remove(mallory.session.myKey);
    await net.settle();
    const honest = [alice, bob, carol].map(m => m.session.myKey).sort();
    expect([...keys(alice)].sort()).toEqual(honest);
    expect([...keys(bob)].sort()).toEqual(honest);
    expect(alice.session.epoch - before).toBe(1 + 5 + 1 + 3);
    await say(net, bob, "still here");
    expect(net.texts(carol)).toContain("still here");
    // A removal is no admission: the members' door stays as it was, and the admin can still clear what is left of a member already out.
    await expect(alice.session.remove(mallory.session.myKey)).rejects.toThrow("Not a member");
  });

  it("keys let in while the admin clears them are bounded and taken out in the same removal", async () => {
    const net = new Net();
    const alice = net.create("alice");
    const bob = await net.admit(alice, "bob"), mallory = await net.admit(alice, "mallory");
    for (const [a, b] of [[alice, bob], [alice, mallory], [bob, mallory]] as const) await net.meet(a, b);
    const sock = await net.admit(mallory, "sock");
    // Each removal the admin commits, the sock answers with more admissions while it is still in.
    const removals: Promise<void>[] = [];
    let answered = 0;
    const onCommit = sock.session.handle.bind(sock.session);
    sock.session.handle = async (from, frame) => {
      const taken = await onCommit(from, frame);
      const f = frame as { t?: string; commit?: { k?: string } };
      if (f.t === "group-commit" && f.commit?.k === "remove" && sock.session.isMember) {
        for (let i = 0; i < 4; i++) removals.push(sock.session.admit(madeUp()).then(() => { answered++; }, () => {}));
      }
      return taken;
    };
    await alice.session.remove(mallory.session.myKey);
    await net.settle(); await Promise.all(removals); await net.settle();
    // How many it gets in before its own removal reaches it depends on the order frames arrive in: never past the bound.
    expect(answered).toBeLessThanOrEqual(bound);
    expect([...keys(alice)].sort()).toEqual([alice, bob].map(m => m.session.myKey).sort());
    expect([...keys(bob)].sort()).toEqual([alice, bob].map(m => m.session.myKey).sort());
  });
});
