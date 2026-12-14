import { createPrivateKey, createPublicKey, type KeyObject, sign as nodeSign, verify as nodeVerify } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { createIdentity, identityFromSeedB64, setVerifyFastPath, sign } from "../src/identity";
import { toBase64Url, utf8Encode } from "../src/bytes";
import { confirmationTag, epochKeys, newEpochSecret } from "../src/groupCrypto";
import {
  // covers: groups.protocol.community-commits, groups.community.join, groups.community.leave, groups.community.remove
  COMMUNITY_CHECKPOINT_TAG, COMMUNITY_CHECKPOINT_WELCOMES, COMMUNITY_LIMITS, CommunitySession, communityCheckpointHash, communityCommitHash,
  communityGroupId, communityKeepsRoom, communityRoster, communityUntaggedHash, createCommunityCheckpoint,
  leaveStatement, leaveStatement3, rosterHash, signCommunity,
  verifyCommunityChain, verifyCommunityChainFromCheckpoint, verifyCommunityChainFromCheckpointPaced,
  verifyCommunityChainPaced, verifyCommunityCheckpoint,
  type CommunityCheckpoint, type CommunityCommit, type CommunityFrame, type CommunityIncomingMessage, type CommunityState,
} from "../src/groupCommunity";
import { sortRoster, type Roster } from "../src/groupCommits";

const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

const limits = COMMUNITY_LIMITS as unknown as { chain: number; handovers: number };
const savedChain = limits.chain;
const savedHandovers = limits.handovers;
afterEach(() => {
  limits.chain = savedChain;
  limits.handovers = savedHandovers;
  COMMUNITY_CHECKPOINT_WELCOMES.taken = false;
  setVerifyFastPath(null);
});

const privKeyCache = new Map<string, KeyObject>();
const pubKeyCache = new Map<string, KeyObject>();
const TEST_CONFIRM_KEY = new Uint8Array(32).fill(7);

function fastSign(msg: Uint8Array, seed: Uint8Array): Uint8Array {
  const id = toBase64Url(seed);
  let key = privKeyCache.get(id);
  if (!key) {
    key = createPrivateKey({
      key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), seed]),
      format: "der",
      type: "pkcs8",
    });
    privKeyCache.set(id, key);
  }
  return new Uint8Array(nodeSign(null, msg, key));
}

const nativeVerify = (sig: Uint8Array, msg: Uint8Array, pub: Uint8Array): boolean => {
  const id = toBase64Url(pub);
  let key = pubKeyCache.get(id);
  if (!key) {
    key = createPublicKey({
      key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), pub]),
      format: "der",
      type: "spki",
    });
    pubKeyCache.set(id, key);
  }
  return nodeVerify(null, msg, key, sig);
};

const silentHooks = {
  save: async (_state: CommunityState) => {},
  broadcast: () => 0,
  direct: () => {},
  addressed: () => {},
  message: () => {},
  changed: () => {},
};

function makeStep(
  g: string,
  parent: CommunityCommit | null,
  parentRoster: Roster | null,
  fields: Partial<CommunityCommit> & Pick<CommunityCommit, "k" | "by">,
  seed: Uint8Array,
  ts = (parent?.ts ?? 0) + 1,
  fast = false,
): { commit: CommunityCommit; roster: Roster } {
  const base = {
    v: 2 as const,
    g,
    e: parent ? parent.e + 1 : 0,
    p: parent ? communityCommitHash(parent) : "",
    ts,
    ...fields,
  };
  const roster = communityRoster(parentRoster, base);
  if (!roster) throw new Error(`Invalid test commit ${fields.k} at epoch ${base.e}`);
  const draft = { ...base, m: rosterHash(roster) } as Omit<CommunityCommit, "sig" | "c">;
  const untagged = communityUntaggedHash(draft);
  if (fast) {
    const c = confirmationTag(TEST_CONFIRM_KEY, untagged);
    const tagged = { ...draft, c };
    const tuple = JSON.stringify([
      2, tagged.g, tagged.e, tagged.p, tagged.k, tagged.m, tagged.by,
      tagged.s ?? "", tagged.x ?? "", tagged.n ?? "", tagged.ls ?? "", tagged.ts, tagged.c,
    ]);
    return { commit: { ...tagged, sig: toBase64Url(fastSign(utf8Encode(tuple), seed)) }, roster };
  }
  const tag = confirmationTag(epochKeys(newEpochSecret(), g, draft.e).confirm, untagged);
  return { commit: signCommunity({ ...draft, c: tag }, seed), roster };
}

interface NetMember {
  name: string;
  session: CommunitySession;
  saved: CommunityState;
  messages: CommunityIncomingMessage[];
  online: boolean;
  seedB64: string;
}

class MiniNet {
  readonly members = new Map<string, NetMember>();
  private pending: Promise<unknown>[] = [];

  private hooks(name: string) {
    const deliver = (to: NetMember | undefined, frame: CommunityFrame): boolean => {
      const me = this.members.get(name)!;
      if (!to || !to.online || !me.online || to === me) return false;
      this.pending.push(to.session.handle(me.session.myKey, clone(frame)));
      return true;
    };
    return {
      save: async (state: CommunityState) => { this.members.get(name)!.saved = state; },
      broadcast: (frame: CommunityFrame) => [...this.members.values()].filter(m => deliver(m, frame)).length,
      direct: (to: string, frame: CommunityFrame) => { deliver(this.byKey(to), frame); },
      addressed: (to: string, frame: CommunityFrame) => { deliver(this.byKey(to), frame); },
      message: (m: CommunityIncomingMessage) => { this.members.get(name)!.messages.push(m); },
      changed: () => {},
    };
  }

  byKey(key: string): NetMember | undefined {
    for (const m of this.members.values()) if (m.session.myKey === key) return m;
    return undefined;
  }

  create(name: string): NetMember {
    const state = CommunitySession.create("Checkpointed Town");
    const m: NetMember = { name, session: null as unknown as CommunitySession, saved: state, messages: [], online: true, seedB64: state.seedB64 };
    this.members.set(name, m);
    m.session = new CommunitySession(state, this.hooks(name));
    return m;
  }

  async admit(by: NetMember, name: string): Promise<NetMember> {
    const seedB64 = createIdentity().seedB64;
    const key = identityFromSeedB64(seedB64).pubKeyZ32;
    const frames = await by.session.admit(key);
    await this.settle();
    const joined = CommunitySession.join(
      { g: by.session.id, host: by.session.entryKey },
      clone(frames.slice(0, -1)),
      clone(frames[frames.length - 1]),
      seedB64,
    );
    if ("error" in joined) throw new Error(joined.error);
    const m: NetMember = { name, session: null as unknown as CommunitySession, saved: joined.state, messages: [], online: true, seedB64 };
    this.members.set(name, m);
    m.session = new CommunitySession(joined.state, this.hooks(name));
    return m;
  }

  async settle(): Promise<void> {
    for (let i = 0; i < 200; i++) {
      const batch = this.pending.splice(0);
      if (!batch.length) break;
      await Promise.all(batch);
    }
  }
}

describe("WISP 903 signed epoch checkpoints", { timeout: 20_000 }, () => {
  it("creates, hashes and verifies checkpoints from genesis and across chained checkpoints", () => {
    const alice = createIdentity(), bob = createIdentity(), carol = createIdentity(), entry1 = createIdentity(), entry2 = createIdentity();
    const nonce = toBase64Url(new Uint8Array(16).fill(11));
    const g = communityGroupId(alice.pubKeyZ32, nonce);

    const c0 = makeStep(g, null, null, { k: "create", by: alice.pubKeyZ32, x: entry1.pubKeyZ32, n: nonce }, alice.seed, 100);
    const cp0Res = createCommunityCheckpoint({ commits: [c0.commit], adminSeed: alice.seed, ts: 105 });
    if ("error" in cp0Res) throw new Error(cp0Res.error);
    expect(cp0Res.checkpoint.e).toBe(0);
    expect(cp0Res.checkpoint.prev).toBeUndefined();
    expect(verifyCommunityCheckpoint(clone(cp0Res.checkpoint), g)).toEqual({ checkpoint: cp0Res.checkpoint });

    const c1 = makeStep(g, c0.commit, c0.roster, { k: "add", by: alice.pubKeyZ32, s: bob.pubKeyZ32 }, alice.seed, 200);
    const c2 = makeStep(g, c1.commit, c1.roster, { k: "add", by: bob.pubKeyZ32, s: carol.pubKeyZ32 }, bob.seed, 300);
    const c3 = makeStep(g, c2.commit, c2.roster, { k: "role", by: alice.pubKeyZ32, s: bob.pubKeyZ32 }, alice.seed, 400);
    const c4 = makeStep(g, c3.commit, c3.roster, { k: "link", by: bob.pubKeyZ32, x: entry2.pubKeyZ32 }, bob.seed, 500);

    const cp1Res = createCommunityCheckpoint({ commits: [c0.commit, c1.commit, c2.commit, c3.commit], adminSeed: bob.seed, ts: 450 });
    if ("error" in cp1Res) throw new Error(cp1Res.error);
    expect(cp1Res.checkpoint.admin).toBe(bob.pubKeyZ32);
    expect(cp1Res.checkpoint.handovers).toHaveLength(1);
    expect(cp1Res.checkpoint.x).toBe(entry1.pubKeyZ32);

    const cp2Res = createCommunityCheckpoint({
      commits: [c4.commit],
      adminSeed: bob.seed,
      prevCheckpoint: cp1Res.checkpoint,
      ts: 550,
    });
    if ("error" in cp2Res) throw new Error(cp2Res.error);
    expect(cp2Res.checkpoint.e).toBe(4);
    expect(cp2Res.checkpoint.x).toBe(entry2.pubKeyZ32);
    expect(cp2Res.checkpoint.prev).toBe(communityCheckpointHash(cp1Res.checkpoint));
    expect(verifyCommunityCheckpoint(clone(cp2Res.checkpoint), g, { prevCheckpoint: cp1Res.checkpoint }))
      .toEqual({ checkpoint: cp2Res.checkpoint });
  });

  it("verifies a checkpointed chain past epoch 3,200 in under 50 ms (sync and paced)", async () => {
    const alice = createIdentity(), bob = createIdentity(), carol = createIdentity(), dave = createIdentity(), entry = createIdentity();
    const nonce = toBase64Url(new Uint8Array(16).fill(3));
    const g = communityGroupId(alice.pubKeyZ32, nonce);

    let cp3200!: CommunityCheckpoint;
    const tail: CommunityCommit[] = [];
    let finalRoster!: Roster;

    // Build a genuine 3,205-commit chain across three checkpoints using Node's native Ed25519 fast path during
    // fixture construction, then restore strict pure-JS verification before benchmarking `verifyCommunityChainFromCheckpoint`.
    setVerifyFastPath(nativeVerify);
    try {
      // Phase 1: epochs 0..1100 (create + add bob + add carol + role alice->bob + rotations).
      const phase1: CommunityCommit[] = [];
      let step = makeStep(g, null, null, { k: "create", by: alice.pubKeyZ32, x: entry.pubKeyZ32, n: nonce }, alice.seed, 1, true);
      phase1.push(step.commit);
      step = makeStep(g, step.commit, step.roster, { k: "add", by: alice.pubKeyZ32, s: bob.pubKeyZ32 }, alice.seed, undefined, true);
      phase1.push(step.commit);
      step = makeStep(g, step.commit, step.roster, { k: "add", by: alice.pubKeyZ32, s: carol.pubKeyZ32 }, alice.seed, undefined, true);
      phase1.push(step.commit);
      step = makeStep(g, step.commit, step.roster, { k: "role", by: alice.pubKeyZ32, s: bob.pubKeyZ32 }, alice.seed, undefined, true);
      phase1.push(step.commit);
      while (step.commit.e < 1100) {
        step = makeStep(g, step.commit, step.roster, { k: "rotate", by: bob.pubKeyZ32 }, bob.seed, undefined, true);
        phase1.push(step.commit);
      }
      const cp1100 = createCommunityCheckpoint({ commits: phase1, adminSeed: bob.seed, ts: 2_000 });
      if ("error" in cp1100) throw new Error(cp1100.error);

      // Phase 2: epochs 1101..2200, including handover bob -> carol.
      const phase2: CommunityCommit[] = [];
      step = makeStep(g, step.commit, step.roster, { k: "role", by: bob.pubKeyZ32, s: carol.pubKeyZ32 }, bob.seed, undefined, true);
      phase2.push(step.commit);
      while (step.commit.e < 2200) {
        step = makeStep(g, step.commit, step.roster, { k: "rotate", by: carol.pubKeyZ32 }, carol.seed, undefined, true);
        phase2.push(step.commit);
      }
      const cp2200 = createCommunityCheckpoint({
        commits: phase2,
        adminSeed: carol.seed,
        prevCheckpoint: cp1100.checkpoint,
        ts: 4_000,
      });
      if ("error" in cp2200) throw new Error(cp2200.error);

      // Phase 3: epochs 2201..3200 compacted into cp3200, plus a 5-commit tail up to epoch 3205.
      const phase3: CommunityCommit[] = [];
      while (step.commit.e < 3200) {
        step = makeStep(g, step.commit, step.roster, { k: "rotate", by: carol.pubKeyZ32 }, carol.seed, undefined, true);
        phase3.push(step.commit);
      }
      const cp3200Res = createCommunityCheckpoint({
        commits: phase3,
        adminSeed: carol.seed,
        prevCheckpoint: cp2200.checkpoint,
        ts: 6_000,
      });
      if ("error" in cp3200Res) throw new Error(cp3200Res.error);
      cp3200 = cp3200Res.checkpoint;

      step = makeStep(g, step.commit, step.roster, { k: "add", by: carol.pubKeyZ32, s: dave.pubKeyZ32 }, carol.seed, undefined, true);
      tail.push(step.commit);
      while (step.commit.e < 3205) {
        step = makeStep(g, step.commit, step.roster, { k: "rotate", by: carol.pubKeyZ32 }, carol.seed, undefined, true);
        tail.push(step.commit);
      }
      finalRoster = step.roster;
    } finally {
      setVerifyFastPath(null);
    }

    // Warm V8 JIT once so cold compilation does not skew wall-clock measurement on shared CI runners.
    expect(verifyCommunityChainFromCheckpoint(clone(cp3200), clone(tail), g)).toHaveProperty("checkpoint");

    const rawCp = clone(cp3200);
    const rawTail = clone(tail);
    const t0 = performance.now();
    const verified = verifyCommunityChainFromCheckpoint(rawCp, rawTail, g);
    const elapsedMs = performance.now() - t0;

    if ("error" in verified) throw new Error(verified.error);
    expect(verified.checkpoint.e).toBe(3200);
    expect(verified.chain).toHaveLength(5);
    expect(verified.chain[verified.chain.length - 1].e).toBe(3205);
    expect(verified.roster).toEqual(finalRoster);
    expect(verified.entry).toBe(entry.pubKeyZ32);
    expect(elapsedMs).toBeLessThan(50);

    const paced = await verifyCommunityChainFromCheckpointPaced(clone(cp3200), clone(tail), g);
    expect(paced).toEqual(verified);
  });

  it("rejects non-admin signatures, forged handovers and wrong domain tags", () => {
    const alice = createIdentity(), bob = createIdentity(), mallory = createIdentity(), entry = createIdentity();
    const nonce = toBase64Url(new Uint8Array(16).fill(5));
    const g = communityGroupId(alice.pubKeyZ32, nonce);

    const c0 = makeStep(g, null, null, { k: "create", by: alice.pubKeyZ32, x: entry.pubKeyZ32, n: nonce }, alice.seed);
    const c1 = makeStep(g, c0.commit, c0.roster, { k: "add", by: alice.pubKeyZ32, s: bob.pubKeyZ32 }, alice.seed);

    // Non-admin member cannot create a checkpoint through the helper.
    expect(createCommunityCheckpoint({ commits: [c0.commit, c1.commit], adminSeed: bob.seed }))
      .toEqual({ error: "Only the current admin can sign a checkpoint" });

    const honest = createCommunityCheckpoint({ commits: [c0.commit, c1.commit], adminSeed: alice.seed, ts: 500 });
    if ("error" in honest) throw new Error(honest.error);

    // 1. Bob re-signs Alice's checkpoint with Bob's own seed while keeping admin = Alice.
    const bobSigned = {
      ...clone(honest.checkpoint),
      sig: toBase64Url(sign(utf8Encode("forged"), bob.seed)),
    };
    expect(verifyCommunityCheckpoint(bobSigned, g)).toEqual({ error: "Checkpoint signature is invalid" });

    // 2. Bob rewrites roster + admin to make himself admin without a role delegation from Alice.
    const selfPromotedRoster: Roster = sortRoster([[alice.pubKeyZ32, "member"], [bob.pubKeyZ32, "admin"]]);
    const selfPromotedR = rosterHash(selfPromotedRoster);
    const fakeCommit = makeStep(g, c0.commit, [[bob.pubKeyZ32, "admin"], [alice.pubKeyZ32, "member"]].sort((a, b) => a[0] < b[0] ? -1 : 1) as Roster, { k: "rotate", by: bob.pubKeyZ32 }, bob.seed).commit;
    const fakeDraft = {
      ...clone(honest.checkpoint),
      h: communityCommitHash(fakeCommit),
      r: selfPromotedR,
      roster: selfPromotedRoster,
      admin: bob.pubKeyZ32,
      commit: fakeCommit,
    };
    const tupleBytes = utf8Encode(JSON.stringify([
      COMMUNITY_CHECKPOINT_TAG, 2, fakeDraft.g, fakeDraft.e, fakeDraft.h, fakeDraft.r, fakeDraft.roster,
      fakeDraft.x, fakeDraft.admin, communityCommitHash(fakeDraft.genesis), [],
      fakeDraft.roster.map(([k]) => [k, fakeDraft.admitted[k] ?? ""]), [], "", fakeDraft.ts,
    ]));
    const selfPromoted: CommunityCheckpoint = { ...fakeDraft, sig: toBase64Url(sign(tupleBytes, bob.seed)) };
    expect(verifyCommunityCheckpoint(selfPromoted, g))
      .toEqual({ error: "Checkpoint signer is not authorized by handover chain" });

    // 3. Bob includes a fake handover signed by Mallory instead of Alice.
    const fakeRole = makeStep(g, c0.commit, sortRoster([[mallory.pubKeyZ32, "admin"], [bob.pubKeyZ32, "member"]]), { k: "role", by: mallory.pubKeyZ32, s: bob.pubKeyZ32 }, mallory.seed).commit;
    const withFakeHandover = { ...clone(selfPromoted), commit: fakeRole, h: communityCommitHash(fakeRole), r: fakeRole.m, handovers: [fakeRole] };
    expect(verifyCommunityCheckpoint(withFakeHandover, g)).toHaveProperty("error");

    // 4. Domain separator mismatch: admin signature over a different tag is rejected.
    const wrongDomainBytes = utf8Encode(JSON.stringify([
      "ghostly-group/2 msg", 2, honest.checkpoint.g, honest.checkpoint.e, honest.checkpoint.h,
      honest.checkpoint.r, honest.checkpoint.roster, honest.checkpoint.x, honest.checkpoint.admin,
      communityCommitHash(honest.checkpoint.genesis), [],
      honest.checkpoint.roster.map(([k]) => [k, honest.checkpoint.admitted[k]]), [], "", honest.checkpoint.ts,
    ]));
    const wrongDomain = { ...clone(honest.checkpoint), sig: toBase64Url(sign(wrongDomainBytes, alice.seed)) };
    expect(verifyCommunityCheckpoint(wrongDomain, g)).toEqual({ error: "Checkpoint signature is invalid" });
  });

  it("rejects forged genesis roots, cross-group replay, tampered rosters and tail discontinuities", () => {
    const alice = createIdentity(), bob = createIdentity(), carol = createIdentity(), entry = createIdentity();
    const g1 = communityGroupId(alice.pubKeyZ32, toBase64Url(new Uint8Array(16).fill(1)));
    const g2Nonce = toBase64Url(new Uint8Array(16).fill(2));
    const g2 = communityGroupId(alice.pubKeyZ32, g2Nonce);

    const c0 = makeStep(g1, null, null, { k: "create", by: alice.pubKeyZ32, x: entry.pubKeyZ32, n: toBase64Url(new Uint8Array(16).fill(1)) }, alice.seed);
    const c1 = makeStep(g1, c0.commit, c0.roster, { k: "add", by: alice.pubKeyZ32, s: bob.pubKeyZ32 }, alice.seed);
    const c2 = makeStep(g1, c1.commit, c1.roster, { k: "add", by: alice.pubKeyZ32, s: carol.pubKeyZ32 }, alice.seed);

    const cpRes = createCommunityCheckpoint({ commits: [c0.commit, c1.commit], adminSeed: alice.seed, ts: 300 });
    if ("error" in cpRes) throw new Error(cpRes.error);
    const cp = cpRes.checkpoint;

    // Cross-group replay rejected.
    expect(verifyCommunityCheckpoint(clone(cp), g2)).toEqual({ error: "Checkpoint for another group" });
    expect(verifyCommunityChainFromCheckpoint(clone(cp), [clone(c2.commit)], g2))
      .toEqual({ error: "Checkpoint for another group" });

    // Current admin tries to swap in a different genesis commit for `g1`.
    const otherGenesis = makeStep(g2, null, null, { k: "create", by: alice.pubKeyZ32, x: entry.pubKeyZ32, n: g2Nonce }, alice.seed).commit;
    expect(verifyCommunityCheckpoint({ ...clone(cp), genesis: otherGenesis }, g1))
      .toEqual({ error: "Commit for another group" });
    const spoofedGenesis = signCommunity({ ...otherGenesis, g: g1 }, alice.seed);
    expect(verifyCommunityCheckpoint({ ...clone(cp), genesis: spoofedGenesis }, g1))
      .toEqual({ error: "The group id is not this genesis's" });

    // Tampered roster (added member, removed member, altered role, unsorted roster) rejected.
    const addedMember = {
      ...clone(cp),
      roster: sortRoster([...cp.roster, [carol.pubKeyZ32, "member"]]),
      admitted: { ...cp.admitted, [carol.pubKeyZ32]: cp.h },
    };
    expect(verifyCommunityCheckpoint(addedMember, g1)).toEqual({ error: "Checkpoint roster hash does not match" });

    const removedMember = {
      ...clone(cp),
      roster: [[alice.pubKeyZ32, "admin"]],
      admitted: { [alice.pubKeyZ32]: cp.admitted[alice.pubKeyZ32] },
    };
    expect(verifyCommunityCheckpoint(removedMember, g1)).toEqual({ error: "Checkpoint roster hash does not match" });

    const twoAdmins = {
      ...clone(cp),
      roster: sortRoster([[alice.pubKeyZ32, "admin"], [bob.pubKeyZ32, "admin"]]),
    };
    expect(verifyCommunityCheckpoint(twoAdmins, g1)).toEqual({ error: "Malformed community checkpoint" });

    const unsorted = { ...clone(cp), roster: [...cp.roster].reverse() };
    if (cp.roster.length > 1) {
      expect(verifyCommunityCheckpoint(unsorted, g1)).toEqual({ error: "Malformed community checkpoint" });
    }

    // Discontinuity and wrong parent between checkpoint and first tail commit rejected.
    const c3 = makeStep(g1, c2.commit, c2.roster, { k: "rotate", by: alice.pubKeyZ32 }, alice.seed);
    expect(verifyCommunityChainFromCheckpoint(clone(cp), [clone(c3.commit)], g1))
      .toEqual({ error: "Commit out of sequence" });
    expect(verifyCommunityChainFromCheckpoint(clone(cp), [clone(c1.commit)], g1))
      .toEqual({ error: "Commit out of sequence" });

    const altC1 = makeStep(g1, c0.commit, c0.roster, { k: "rotate", by: alice.pubKeyZ32 }, alice.seed);
    const wrongParentTail = makeStep(g1, altC1.commit, altC1.roster, { k: "add", by: alice.pubKeyZ32, s: carol.pubKeyZ32 }, alice.seed);
    expect(verifyCommunityChainFromCheckpoint(clone(cp), [clone(wrongParentTail.commit)], g1))
      .toEqual({ error: "Commit does not follow its parent" });
  });

  it("rejects former-admin checkpoints after handover (both rollback and higher-epoch forks, including ping-pong handovers)", async () => {
    const net = new MiniNet();
    const alice = net.create("alice");
    const bob = await net.admit(alice, "bob");
    const carol = await net.admit(alice, "carol");

    // Snapshot Alice's state BEFORE she hands over admin to Bob.
    const aliceBeforeHandover = new CommunitySession(clone(alice.session.state), silentHooks);
    const preHandoverCp = aliceBeforeHandover.createCheckpoint();
    if ("error" in preHandoverCp) throw new Error(preHandoverCp.error);

    // Alice transfers admin to Bob, then Bob transfers back to Alice, then Alice transfers to Bob again.
    await alice.session.transferAdmin(bob.session.myKey);
    await net.settle();
    await bob.session.transferAdmin(alice.session.myKey);
    await net.settle();
    const aliceMidState = clone(alice.session.state);
    await alice.session.transferAdmin(bob.session.myKey);
    await net.settle();
    await bob.session.rotate();
    await net.settle();

    expect(carol.session.admin).toBe(bob.session.myKey);
    const knownEpoch = carol.session.epoch;

    // 1. Rollback: Alice presents her pre-handover checkpoint (`e < carol.epoch`) -> rejected.
    expect(carol.session.verifyCheckpointAdvance(clone(preHandoverCp.checkpoint), []))
      .toEqual({ error: "Checkpoint rolls back a newer epoch" });

    // 2. High-epoch fork from before the first handover: Alice advances `aliceBeforeHandover` way past Carol's epoch
    // (`e > knownEpoch`) where Alice never handed over to Bob, and signs a checkpoint at that higher epoch!
    for (let i = 0; i < knownEpoch + 20; i++) await aliceBeforeHandover.rotate();
    expect(aliceBeforeHandover.epoch).toBeGreaterThan(knownEpoch);
    const evilForkCp = aliceBeforeHandover.createCheckpoint();
    if ("error" in evilForkCp) throw new Error(evilForkCp.error);
    // Standalone it looks self-consistent from genesis, but Carol knows Bob became admin at `knownEpoch`!
    expect(verifyCommunityCheckpoint(clone(evilForkCp.checkpoint), alice.session.id)).toHaveProperty("checkpoint");
    expect(carol.session.verifyCheckpointAdvance(clone(evilForkCp.checkpoint), []))
      .toEqual({ error: "Checkpoint drops a known admin handover" });

    // 3. Ping-pong replay: Alice branches from `aliceMidState` (which includes `Alice -> Bob -> Alice`, before the
    // final `Alice -> Bob`), inflates epochs above `knownEpoch`, and signs a checkpoint using Bob's earlier `Bob -> Alice`!
    const aliceMid = new CommunitySession(aliceMidState, silentHooks);
    for (let i = 0; i < 20; i++) await aliceMid.rotate();
    expect(aliceMid.epoch).toBeGreaterThan(knownEpoch);
    const evilPingPongCp = aliceMid.createCheckpoint();
    if ("error" in evilPingPongCp) throw new Error(evilPingPongCp.error);
    expect(carol.session.verifyCheckpointAdvance(clone(evilPingPongCp.checkpoint), []))
      .toEqual({ error: "Checkpoint drops a known admin handover" });

    // 4. Genuine checkpoint signed by the real current admin (Bob) at a higher epoch succeeds on Carol!
    await bob.session.rotate();
    await net.settle();
    // Advance Bob alone by one more commit and checkpoint.
    carol.online = false;
    await bob.session.rotate();
    const bobHonestCp = bob.session.createCheckpoint();
    if ("error" in bobHonestCp) throw new Error(bobHonestCp.error);
    const validAdvance = carol.session.verifyCheckpointAdvance(clone(bobHonestCp.checkpoint), []);
    expect(validAdvance).toHaveProperty("checkpoint");
  });

  it("a newcomer refuses a welcome that carries a checkpoint: it has no known state to hold a former admin's one against", async () => {
    const net = new MiniNet();
    const alice = net.create("alice");
    const bob = await net.admit(alice, "bob");
    await net.admit(alice, "carol");

    // Alice keeps a copy from before she hands the role to Bob; the link stays the same.
    const aliceCopy = new CommunitySession(clone(alice.session.state), silentHooks);
    await alice.session.transferAdmin(bob.session.myKey);
    await net.settle();
    await bob.session.rotate();
    await net.settle();

    // On the copy she still signs as admin: a checkpoint past the real epoch that leaves the hand-over out, then a newcomer.
    for (let i = 0; i < 5; i++) await aliceCopy.rotate();
    const cp = aliceCopy.createCheckpoint();
    if ("error" in cp) throw new Error(cp.error);
    expect(await aliceCopy.applyCheckpoint(clone(cp.checkpoint))).toHaveProperty("checkpoint");
    const daveSeed = createIdentity().seedB64;
    const frames = await aliceCopy.admit(identityFromSeedB64(daveSeed).pubKeyZ32);
    const welcome = frames[frames.length - 1] as { checkpoint?: unknown };
    expect(welcome.checkpoint).toBeDefined();

    const link = { g: bob.session.id, host: bob.session.entryKey };
    expect(link.host).toBe(aliceCopy.entryKey);
    const joined = CommunitySession.join(link, clone(frames.slice(0, -1)), clone(welcome), daveSeed);
    const paced = await CommunitySession.joinPaced(link, clone(frames.slice(0, -1)), clone(welcome), daveSeed);
    expect(joined).toEqual({ error: "This welcome carries a checkpoint, which this app does not take" });
    expect(paced).toEqual({ error: "This welcome carries a checkpoint, which this app does not take" });
  });

  it("lifts the 2,048-commit ceiling in CommunitySession via compaction, preserves keepsRoom, joins newcomers and blocks ls replay", async () => {
    COMMUNITY_CHECKPOINT_WELCOMES.taken = true;
    limits.chain = 22;
    const net = new MiniNet();
    const alice = net.create("alice");
    const bob = await net.admit(alice, "bob");
    const carol = await net.admit(alice, "carol");

    // Bob leaves (exposing Bob's bare `ls` and first `ls3` on the chain), then re-joins before compaction!
    const firstLeaveFrame = await bob.session.leave();
    expect(firstLeaveFrame).not.toBeNull();
    expect(await alice.session.commitPendingLeaves()).toBe(1);
    await net.settle();

    const bobRejoinFrames = await alice.session.admit(identityFromSeedB64(bob.seedB64).pubKeyZ32);
    await net.settle();
    const bobRejoined = CommunitySession.join(
      { g: alice.session.id, host: alice.session.entryKey },
      clone(bobRejoinFrames.slice(0, -1)),
      clone(bobRejoinFrames[bobRejoinFrames.length - 1]),
      bob.seedB64,
    );
    if ("error" in bobRejoined) throw new Error(bobRejoined.error);
    bob.saved = bobRejoined.state;
    bob.session = new CommunitySession(bobRejoined.state, {
      ...silentHooks,
      broadcast: frame => {
        for (const m of net.members.values()) if (m !== bob && m.online) void m.session.handle(bob.session.myKey, clone(frame));
        return 2;
      },
    });

    // Advance until uncompacted `keepsRoom` fills (`chain = 22`, 3 members -> `2 * 2 = 4` reserved, stops after epoch 17).
    while (communityKeepsRoom(alice.session.epoch + 1, alice.session.roster)) {
      await alice.session.rotate();
      await net.settle();
    }
    await expect(alice.session.rotate()).rejects.toThrow(/membership history limit/);

    // Compact Alice, Bob and Carol at the current tip, then push well past epoch 55 (more than 2.5x `limits.chain`!).
    for (let round = 0; round < 4; round++) {
      const cpRes = alice.session.createCheckpoint();
      if ("error" in cpRes) throw new Error(cpRes.error);
      for (const m of [alice, bob, carol]) {
        const applied = await m.session.applyCheckpoint(clone(cpRes.checkpoint));
        expect(applied).toEqual({ checkpoint: cpRes.checkpoint });
      }
      for (let step = 0; step < 12; step++) {
        await alice.session.rotate();
        await net.settle();
      }
    }
    expect(alice.session.epoch).toBeGreaterThan(55);
    expect(alice.session.state.chain.length).toBeLessThanOrEqual(limits.chain);

    // Replay attack: someone replays Bob's stale pre-checkpoint `ls` (both without `ls3` and with first admission's `ls3`)!
    const staleBareOnly = { t: "group-leave" as const, v: 2 as const, g: alice.session.id, s: bob.session.myKey, ls: firstLeaveFrame!.ls };
    expect(await alice.session.handle(carol.session.myKey, staleBareOnly)).toBe(false);
    expect(await alice.session.handle(carol.session.myKey, clone(firstLeaveFrame!))).toBe(false);
    expect(alice.session.roster.some(([k]) => k === bob.session.myKey)).toBe(true);

    // A brand-new joiner Dave joins the compacted community at epoch > 55 and exchanges messages!
    const dave = await net.admit(alice, "dave");
    expect(dave.session.state.checkpoint?.e).toBe(alice.session.state.checkpoint?.e);
    expect(dave.session.epoch).toBe(alice.session.epoch);
    const sent = await dave.session.sendText("hello past ceiling", "Dave");
    expect(sent).toHaveProperty("id");
    await net.settle();
    expect(alice.messages.map(m => m.text)).toContain("hello past ceiling");

    // Honest Bob leaves from compacted state: signs `ls3` against `checkpoint.admitted[bob]` and succeeds!
    const honestLeave = await bob.session.leave();
    expect(honestLeave?.ls3).toBeDefined();
    await alice.session.handle(bob.session.myKey, clone(honestLeave!));
    expect(await alice.session.commitPendingLeaves()).toBe(1);
    await net.settle();
    expect(alice.session.roster.some(([k]) => k === bob.session.myKey)).toBe(false);

    // Metadata rename and `joinPaced` work cleanly on the compacted high-epoch chain too.
    await alice.session.rename("Town 2.0");
    await net.settle();
    expect(dave.session.name).toBe("Town 2.0");
    const erinSeed = createIdentity().seedB64;
    const erinFrames = await alice.session.admit(identityFromSeedB64(erinSeed).pubKeyZ32);
    const erinJoined = await CommunitySession.joinPaced(
      { g: alice.session.id, host: alice.session.entryKey },
      clone(erinFrames.slice(0, -1)),
      clone(erinFrames[erinFrames.length - 1]),
      erinSeed,
    );
    expect("state" in erinJoined && erinJoined.state.checkpoint?.e).toBe(alice.session.state.checkpoint?.e);

    // Oversized tail (`> COMMUNITY_LIMITS.chain`) is rejected.
    const curCp = alice.session.state.checkpoint!;
    const fakeOversizedTail = Array.from({ length: limits.chain + 1 }, () => alice.session.top);
    expect(verifyCommunityChainFromCheckpoint(clone(curCp), fakeOversizedTail, alice.session.id))
      .toEqual({ error: "Membership chain too long" });
  });

  it("compacts handover cycles when role transfers exceed COMMUNITY_LIMITS.handovers while keeping recent handovers intact", () => {
    limits.handovers = 8;
    const alice = createIdentity(), bob = createIdentity(), carol = createIdentity(), entry = createIdentity();
    const nonce = toBase64Url(new Uint8Array(16).fill(9));
    const g = communityGroupId(alice.pubKeyZ32, nonce);

    const commits: CommunityCommit[] = [];
    let step = makeStep(g, null, null, { k: "create", by: alice.pubKeyZ32, x: entry.pubKeyZ32, n: nonce }, alice.seed);
    commits.push(step.commit);
    step = makeStep(g, step.commit, step.roster, { k: "add", by: alice.pubKeyZ32, s: bob.pubKeyZ32 }, alice.seed);
    commits.push(step.commit);
    step = makeStep(g, step.commit, step.roster, { k: "add", by: alice.pubKeyZ32, s: carol.pubKeyZ32 }, alice.seed);
    commits.push(step.commit);

    // 14 back-and-forth role transfers (exceeding `limits.handovers = 8`), ending with Carol.
    for (let i = 0; i < 6; i++) {
      step = makeStep(g, step.commit, step.roster, { k: "role", by: alice.pubKeyZ32, s: bob.pubKeyZ32 }, alice.seed);
      commits.push(step.commit);
      step = makeStep(g, step.commit, step.roster, { k: "role", by: bob.pubKeyZ32, s: alice.pubKeyZ32 }, bob.seed);
      commits.push(step.commit);
    }
    step = makeStep(g, step.commit, step.roster, { k: "role", by: alice.pubKeyZ32, s: carol.pubKeyZ32 }, alice.seed);
    commits.push(step.commit);

    const cpRes = createCommunityCheckpoint({ commits, adminSeed: carol.seed, ts: 9_000 });
    if ("error" in cpRes) throw new Error(cpRes.error);
    expect(cpRes.checkpoint.handovers.length).toBeLessThanOrEqual(8);
    expect(cpRes.checkpoint.admin).toBe(carol.pubKeyZ32);
    expect(verifyCommunityCheckpoint(clone(cpRes.checkpoint), g)).toEqual({ checkpoint: cpRes.checkpoint });
  });

  it("refuses former-admin old-epoch checkpoints and refuses tampered x, admitted, handovers or out in applyCheckpoint", async () => {
    const signRawCheckpoint = (draft: Omit<CommunityCheckpoint, "sig">, seed: Uint8Array): CommunityCheckpoint => {
      const bytes = utf8Encode(JSON.stringify([
        COMMUNITY_CHECKPOINT_TAG, 2, draft.g, draft.e, draft.h, draft.r, draft.roster,
        draft.x, draft.admin, communityCommitHash(draft.genesis),
        draft.handovers.map(c => communityCommitHash(c)),
        draft.roster.map(([k]) => [k, draft.admitted[k] ?? ""]),
        Object.keys(draft.out).sort().map(k => {
          const d = draft.out[k];
          return [k, d.e, d.ts, d.k, d.h];
        }),
        draft.prev ?? "", draft.ts,
      ]));
      return { ...draft, sig: toBase64Url(sign(bytes, seed)) };
    };

    const net = new MiniNet();
    const alice = net.create("alice");
    const bob = await net.admit(alice, "bob");
    const carol = await net.admit(alice, "carol");
    const dave = await net.admit(alice, "dave");
    await alice.session.remove(dave.session.myKey);
    await net.settle();
    await alice.session.rotate();
    await net.settle();

    // Snapshot Alice's state before she hands the admin role to Bob.
    const aliceOld = new CommunitySession(clone(alice.session.state), silentHooks);
    const aliceOldCp = aliceOld.createCheckpoint();
    if ("error" in aliceOldCp) throw new Error(aliceOldCp.error);
    const realEntry = carol.session.entryKey;

    // Alice transfers admin to Bob, and Bob rotates.
    await alice.session.transferAdmin(bob.session.myKey);
    await net.settle();
    await bob.session.rotate();
    await net.settle();
    expect(carol.session.admin).toBe(bob.session.myKey);

    // 1. Plain member Alice signs a checkpoint at her old admin epoch with forged `x` and bogus `admitted` hashes.
    const fakeEntry = createIdentity().pubKeyZ32;
    const bogusHash = "ab".repeat(32);
    const aliceSeed = identityFromSeedB64(alice.seedB64).seed;
    const forgedByExAdmin = signRawCheckpoint({
      ...clone(aliceOldCp.checkpoint),
      x: fakeEntry,
      admitted: Object.fromEntries(aliceOldCp.checkpoint.roster.map(([k]) => [k, bogusHash])),
    }, aliceSeed);
    expect(await carol.session.applyCheckpoint(forgedByExAdmin))
      .toEqual({ error: "Checkpoint is not signed by the current admin" });
    expect(carol.session.entryKey).toBe(realEntry);

    // 2. Even the CURRENT admin (Bob) cannot lie about `x`, `admitted`, `out` or `handovers` in `applyCheckpoint`!
    const bobHonest = bob.session.createCheckpoint();
    if ("error" in bobHonest) throw new Error(bobHonest.error);
    const bobSeed = identityFromSeedB64(bob.seedB64).seed;

    const forgedX = signRawCheckpoint({ ...clone(bobHonest.checkpoint), x: fakeEntry }, bobSeed);
    expect(await carol.session.applyCheckpoint(forgedX))
      .toEqual({ error: "Checkpoint entry key does not match main branch" });
    expect(carol.session.entryKey).toBe(realEntry);

    const forgedAdmitted = signRawCheckpoint({
      ...clone(bobHonest.checkpoint),
      admitted: { ...bobHonest.checkpoint.admitted, [carol.session.myKey]: bogusHash },
    }, bobSeed);
    expect(await carol.session.applyCheckpoint(forgedAdmitted))
      .toEqual({ error: "Checkpoint admissions do not match main branch" });

    const forgedDroppedOut = signRawCheckpoint({ ...clone(bobHonest.checkpoint), out: {} }, bobSeed);
    expect(await carol.session.applyCheckpoint(forgedDroppedOut))
      .toEqual({ error: "Checkpoint departures do not match main branch" });

    // Honest checkpoint from Bob applies cleanly on Carol, and Carol's honest `ls3` leave verifies on Bob!
    expect(await carol.session.applyCheckpoint(clone(bobHonest.checkpoint)))
      .toEqual({ checkpoint: bobHonest.checkpoint });
    expect(await bob.session.applyCheckpoint(clone(bobHonest.checkpoint)))
      .toEqual({ checkpoint: bobHonest.checkpoint });
    const carolLeave = await carol.session.leave();
    expect(carolLeave?.ls3).toBeDefined();
    await net.settle();
    expect(await bob.session.commitPendingLeaves()).toBe(1);
    await net.settle();
    expect(bob.session.roster.some(([k]) => k === carol.session.myKey)).toBe(false);
  });

  it("preserves wasRemoved, outAt, outKind, heardAfterOut, farewell and former-admin removal across compaction and welcomes", async () => {
    COMMUNITY_CHECKPOINT_WELCOMES.taken = true;
    const net = new MiniNet();
    const alice = net.create("alice");
    const bob = await net.admit(alice, "bob");
    const carol = await net.admit(alice, "carol");
    const dave = await net.admit(alice, "dave");

    // Dave says goodbye and leaves cleanly (recording a `group-left` mark on Bob).
    const daveSent = await dave.session.sendText("goodbye before leave", "Dave", 1_500);
    expect(daveSent).toHaveProperty("id");
    await net.settle();
    const davePreLeaveState = clone(dave.session.state);
    const daveLeave = await dave.session.leave();
    expect(daveLeave).not.toBeNull();
    await net.settle();
    expect(await bob.session.commitPendingLeaves(2_000)).toBe(1);
    await net.settle();

    // Carol goes offline while still believing she is active, and saves her pre-removal epoch state to attempt a post-removal send.
    carol.online = false;
    const carolOfflineState = clone(carol.session.state);
    await alice.session.remove(carol.session.myKey, 3_000);
    await net.settle();

    // Alice transfers admin to Bob, then Bob removes former-admin Alice, replaces the link and rotates!
    await alice.session.transferAdmin(bob.session.myKey, 4_000);
    await net.settle();
    alice.online = false;
    await bob.session.remove(alice.session.myKey, 5_000);
    const rotatedLinkKey = await bob.session.replaceLink(false, 6_000);
    await bob.session.rotate(7_000);

    expect(bob.session.wasRemoved(carol.session.myKey)).toBe(true);
    expect(bob.session.outAt(carol.session.myKey)).toBe(3_000);
    expect(bob.session.outKind(carol.session.myKey)).toBe("remove");
    expect(bob.session.wasRemoved(dave.session.myKey)).toBe(true);
    expect(bob.session.outAt(dave.session.myKey)).toBe(2_000);
    expect(bob.session.outKind(dave.session.myKey)).toBe("leave");
    expect(bob.session.wasRemoved(alice.session.myKey)).toBe(true);
    expect(bob.session.outAt(alice.session.myKey)).toBe(5_000);

    // Compact Bob right at the tip (`chain` shrinks to `[cp.commit]`) and admit newcomer Erin via compacted welcome.
    const cpRes = bob.session.createCheckpoint(bob.session.epoch, 7_500);
    if ("error" in cpRes) throw new Error(cpRes.error);
    expect(await bob.session.applyCheckpoint(clone(cpRes.checkpoint))).toEqual({ checkpoint: cpRes.checkpoint });
    expect(bob.session.state.chain).toHaveLength(1);
    const erin = await net.admit(bob, "erin");

    // 1. Both compacted Bob and newcomer Erin preserve `wasRemoved`, `outAt` and `outKind` for Carol, Dave and removed ex-admin Alice!
    for (const peer of [bob.session, erin.session]) {
      expect(peer.wasRemoved(carol.session.myKey)).toBe(true);
      expect(peer.outAt(carol.session.myKey)).toBe(3_000);
      expect(peer.outKind(carol.session.myKey)).toBe("remove");
      expect(peer.wasRemoved(dave.session.myKey)).toBe(true);
      expect(peer.outAt(dave.session.myKey)).toBe(2_000);
      expect(peer.outKind(dave.session.myKey)).toBe("leave");
      expect(peer.wasRemoved(alice.session.myKey)).toBe(true);
      expect(peer.outAt(alice.session.myKey)).toBe(5_000);
      expect(peer.outKind(alice.session.myKey)).toBe("remove");
    }

    // 2. Removed Carol tries to send a message sealed under the pre-removal epoch secret she still holds -> dropped!
    const carolGhost = new CommunitySession(clone(carolOfflineState), silentHooks);
    let ghostFrame: CommunityFrame | undefined;
    const carolSender = new CommunitySession(clone(carolOfflineState), {
      ...silentHooks,
      broadcast: frame => { ghostFrame = frame; return 1; },
    });
    await carolSender.sendText("post-removal ghost message", "Carol", 8_000);
    expect(ghostFrame?.t).toBe("group-msg");
    expect(await bob.session.handle(erin.session.myKey, clone(ghostFrame!))).toBe(false);
    expect(bob.messages.map(m => m.text)).not.toContain("post-removal ghost message");

    // 3. Dave's clone tries to sign one more message past his `group-left` high-water mark -> dropped!
    let postLeaveFrame: CommunityFrame | undefined;
    const daveClone = new CommunitySession(davePreLeaveState, {
      ...silentHooks,
      broadcast: frame => { postLeaveFrame = frame; return 1; },
    });
    await daveClone.sendText("after leave mark", "Dave", 8_100);
    expect(postLeaveFrame?.t).toBe("group-msg");
    expect(await bob.session.handle(erin.session.myKey, clone(postLeaveFrame!))).toBe(false);
    expect(bob.messages.map(m => m.text)).not.toContain("after leave mark");

    // 4. Returning offline Carol sends `group-sync` -> compacted Bob's `farewell` hands ONLY commits up to Carol's
    // `remove` commit (never leaking `rotatedLinkKey`), and Carol transitions to `removed`!
    const farewellFrames = bob.session.farewell(carolGhost.myKey, carolGhost.syncFrame());
    expect(farewellFrames.length).toBeGreaterThan(0);
    expect(farewellFrames[farewellFrames.length - 1].commit).toMatchObject({ k: "remove", s: carolGhost.myKey });
    expect(farewellFrames.some(f => f.commit.x === rotatedLinkKey)).toBe(false);
    for (const frame of farewellFrames) await carolGhost.handle(bob.session.myKey, clone(frame));
    expect(carolGhost.status).toBe("removed");
    expect(carolGhost.entryKey).not.toBe(rotatedLinkKey);

    // 5. Removed former admin Alice (named in `cp.genesis` and `cp.handovers`) does not count as `wasAdmin` after removal:
    // an unparented commit signed by Alice is not buffered in `pendingCommits`.
    const unknownParent = "ff".repeat(32);
    const aliceSeed = identityFromSeedB64(alice.seedB64).seed;
    const fakeUnparented = signCommunity({
      v: 2, g: bob.session.id, e: bob.session.epoch + 5, p: unknownParent, k: "rotate",
      m: rosterHash([[alice.session.myKey, "admin"]]), by: alice.session.myKey, ts: 9_000,
      c: confirmationTag(TEST_CONFIRM_KEY, "00".repeat(32)),
    }, aliceSeed);
    expect(await bob.session.handle(erin.session.myKey, { t: "group-commit", v: 2, g: bob.session.id, commit: fakeUnparented })).toBe(false);
    expect((bob.session as unknown as { pendingCommits: Map<string, unknown> }).pendingCommits.size).toBe(0);

    // 6. When Carol is re-admitted, `wasRemoved` and `outAt` clear immediately!
    await bob.session.admit(carolGhost.myKey, 9_500);
    expect(bob.session.wasRemoved(carolGhost.myKey)).toBe(false);
    expect(bob.session.outAt(carolGhost.myKey)).toBeUndefined();
    expect(bob.session.outKind(carolGhost.myKey)).toBeUndefined();
  });

  it("preserves 100% backward compatibility with uncheckpointed chains", async () => {
    const alice = createIdentity(), bob = createIdentity(), entry = createIdentity();
    const nonce = toBase64Url(new Uint8Array(16).fill(12));
    const g = communityGroupId(alice.pubKeyZ32, nonce);
    const c0 = makeStep(g, null, null, { k: "create", by: alice.pubKeyZ32, x: entry.pubKeyZ32, n: nonce }, alice.seed);
    const c1 = makeStep(g, c0.commit, c0.roster, { k: "add", by: alice.pubKeyZ32, s: bob.pubKeyZ32 }, alice.seed);
    const syncRes = verifyCommunityChain(clone([c0.commit, c1.commit]), g);
    const pacedRes = await verifyCommunityChainPaced(clone([c0.commit, c1.commit]), g);
    expect(syncRes).toEqual(pacedRes);
    expect("chain" in syncRes && syncRes.chain).toHaveLength(2);
  });

  it("rejects post-checkpoint leave replay with bare ls or stale ls3 across chain verifiers and welcomes", async () => {
    const alice = createIdentity(), bob = createIdentity(), carol = createIdentity();
    const entry = createIdentity();
    const nonce = toBase64Url(new Uint8Array(16).fill(21));
    const g = communityGroupId(alice.pubKeyZ32, nonce);
    const c0 = makeStep(g, null, null, { k: "create", by: alice.pubKeyZ32, x: entry.pubKeyZ32, n: nonce }, alice.seed, 100);
    const c1 = makeStep(g, c0.commit, c0.roster, { k: "add", by: alice.pubKeyZ32, s: bob.pubKeyZ32 }, alice.seed, 101);
    const c2 = makeStep(g, c1.commit, c1.roster, { k: "add", by: alice.pubKeyZ32, s: carol.pubKeyZ32 }, alice.seed, 102);
    const bareLs = toBase64Url(sign(leaveStatement(g, bob.pubKeyZ32), bob.seed));
    const staleLs3 = toBase64Url(sign(leaveStatement3(g, bob.pubKeyZ32, communityCommitHash(c1.commit)), bob.seed));
    const c3 = makeStep(g, c2.commit, c2.roster, { k: "leave", by: carol.pubKeyZ32, s: bob.pubKeyZ32, ls: bareLs, ls3: staleLs3 }, carol.seed, 103);
    const c4 = makeStep(g, c3.commit, c3.roster, { k: "add", by: alice.pubKeyZ32, s: bob.pubKeyZ32 }, alice.seed, 104);
    const cpRes = createCommunityCheckpoint({ commits: [c0.commit, c1.commit, c2.commit, c3.commit, c4.commit], adminSeed: alice.seed, ts: 200 });
    if ("error" in cpRes) throw new Error(cpRes.error);
    const cp = cpRes.checkpoint;

    const forgedBare = makeStep(g, c4.commit, c4.roster, { k: "leave", by: carol.pubKeyZ32, s: bob.pubKeyZ32, ls: bareLs }, carol.seed, 205);
    const forgedStale = makeStep(g, c4.commit, c4.roster, { k: "leave", by: carol.pubKeyZ32, s: bob.pubKeyZ32, ls: bareLs, ls3: staleLs3 }, carol.seed, 205);
    expect(verifyCommunityChainFromCheckpoint(cp, [forgedBare.commit], g)).toEqual({ error: "This leave is not for the member's current admission" });
    expect(await verifyCommunityChainFromCheckpointPaced(cp, [forgedBare.commit], g)).toEqual({ error: "This leave is not for the member's current admission" });
    expect(verifyCommunityChainFromCheckpoint(cp, [forgedStale.commit], g)).toEqual({ error: "This leave is not for the member's current admission" });
    expect(createCommunityCheckpoint({ commits: [forgedBare.commit], adminSeed: alice.seed, prevCheckpoint: cp, ts: 210 })).toEqual({
      error: "This leave is not for the member's current admission",
    });

    // Valid ls3 naming cp.admitted[bob] (c4) succeeds, and after a tail re-add (c6), ls3 must name c6 rather than c4.
    const validCpLs3 = toBase64Url(sign(leaveStatement3(g, bob.pubKeyZ32, communityCommitHash(c4.commit)), bob.seed));
    const c5 = makeStep(g, c4.commit, c4.roster, { k: "leave", by: carol.pubKeyZ32, s: bob.pubKeyZ32, ls: bareLs, ls3: validCpLs3 }, carol.seed, 205);
    const c6 = makeStep(g, c5.commit, c5.roster, { k: "add", by: alice.pubKeyZ32, s: bob.pubKeyZ32 }, alice.seed, 206);
    expect(verifyCommunityChainFromCheckpoint(cp, [c5.commit, c6.commit], g)).toHaveProperty("chain");

    const replayCpLs3AfterTailAdd = makeStep(g, c6.commit, c6.roster, { k: "leave", by: carol.pubKeyZ32, s: bob.pubKeyZ32, ls: bareLs, ls3: validCpLs3 }, carol.seed, 207);
    expect(verifyCommunityChainFromCheckpoint(cp, [c5.commit, c6.commit, replayCpLs3AfterTailAdd.commit], g)).toEqual({
      error: "This leave is not for the member's current admission",
    });
    const validTailLs3 = toBase64Url(sign(leaveStatement3(g, bob.pubKeyZ32, communityCommitHash(c6.commit)), bob.seed));
    const c7 = makeStep(g, c6.commit, c6.roster, { k: "leave", by: carol.pubKeyZ32, s: bob.pubKeyZ32, ls: bareLs, ls3: validTailLs3 }, carol.seed, 207);
    expect(verifyCommunityChainFromCheckpoint(cp, [c5.commit, c6.commit, c7.commit], g)).toHaveProperty("chain");
  });

  it("rejects tampered commit signatures at e=0 and k=role and empty parent hashes at e>=1", () => {
    const alice = createIdentity(), bob = createIdentity(), entry = createIdentity();
    const nonce = toBase64Url(new Uint8Array(16).fill(22));
    const g = communityGroupId(alice.pubKeyZ32, nonce);
    const c0 = makeStep(g, null, null, { k: "create", by: alice.pubKeyZ32, x: entry.pubKeyZ32, n: nonce }, alice.seed, 100);
    const cp0Res = createCommunityCheckpoint({ commits: [c0.commit], adminSeed: alice.seed, ts: 100 });
    if ("error" in cp0Res) throw new Error(cp0Res.error);
    const tamperedCp0 = clone(cp0Res.checkpoint);
    tamperedCp0.commit.sig = "A".repeat(86);
    expect(verifyCommunityCheckpoint(tamperedCp0, g)).toEqual({ error: "Checkpoint commit signature is invalid" });

    const c1 = makeStep(g, c0.commit, c0.roster, { k: "add", by: alice.pubKeyZ32, s: bob.pubKeyZ32 }, alice.seed, 101);
    const c2 = makeStep(g, c1.commit, c1.roster, { k: "role", by: alice.pubKeyZ32, s: bob.pubKeyZ32 }, alice.seed, 102);
    const cp2Res = createCommunityCheckpoint({ commits: [c0.commit, c1.commit, c2.commit], adminSeed: bob.seed, ts: 103 });
    if ("error" in cp2Res) throw new Error(cp2Res.error);
    const tamperedCp2 = clone(cp2Res.checkpoint);
    tamperedCp2.commit.sig = "A".repeat(86);
    expect(verifyCommunityCheckpoint(tamperedCp2, g)).toEqual({ error: "Checkpoint commit signature is invalid" });

    // Empty p="" on cp.commit at e=2 signed by admin must also be rejected.
    const badParentDraft = { v: 2 as const, g, e: 2, p: "", k: "rotate" as const, m: rosterHash(c1.roster), by: alice.pubKeyZ32, ts: 105 };
    const badParentCommit = signCommunity({
      ...badParentDraft,
      c: confirmationTag(epochKeys(newEpochSecret(), g, 2).confirm, communityUntaggedHash(badParentDraft)),
    }, alice.seed);
    const hBad = communityCommitHash(badParentCommit);
    const admitted = { [alice.pubKeyZ32]: communityCommitHash(c0.commit), [bob.pubKeyZ32]: communityCommitHash(c1.commit) };
    const badDraft = {
      v: 2 as const, g, e: 2, h: hBad, r: rosterHash(c1.roster), roster: c1.roster, x: entry.pubKeyZ32,
      admin: alice.pubKeyZ32, commit: badParentCommit, genesis: c0.commit, handovers: [] as CommunityCommit[],
      admitted, out: {}, ts: 106,
    };
    const badTuple = JSON.stringify([
      COMMUNITY_CHECKPOINT_TAG, 2, badDraft.g, badDraft.e, badDraft.h, badDraft.r, badDraft.roster,
      badDraft.x, badDraft.admin, communityCommitHash(c0.commit), [],
      badDraft.roster.map(([k]) => [k, admitted[k]]), [], "", badDraft.ts,
    ]);
    const badParentCp = { ...badDraft, sig: toBase64Url(sign(utf8Encode(badTuple), alice.seed)) };
    expect(verifyCommunityCheckpoint(badParentCp, g)).toEqual({ error: "Checkpoint commit does not match checkpoint" });
  });

  it("preserves prevCheckpoint.e admin boundary when compacting >128 handovers across chained checkpoints", async () => {
    setVerifyFastPath(nativeVerify);
    const net = new MiniNet();
    const alice = net.create("alice");
    const bob = await net.admit(alice, "bob");

    await alice.session.transferAdmin(bob.session.myKey, 1_020);
    await net.settle();
    const cp1Res = bob.session.createCheckpoint(bob.session.epoch, 1_025);
    if ("error" in cp1Res) throw new Error(cp1Res.error);
    const cp1 = cp1Res.checkpoint;
    expect(await alice.session.applyCheckpoint(clone(cp1))).toHaveProperty("checkpoint");
    expect(await bob.session.applyCheckpoint(clone(cp1))).toHaveProperty("checkpoint");

    await bob.session.transferAdmin(alice.session.myKey, 1_030);
    await net.settle();
    for (let i = 0; i < 65; i++) {
      await alice.session.transferAdmin(bob.session.myKey, 1_040 + i * 2);
      await net.settle();
      await bob.session.transferAdmin(alice.session.myKey, 1_041 + i * 2);
      await net.settle();
    }

    const cp2Res = alice.session.createCheckpoint(alice.session.epoch, 2_000);
    expect(cp2Res).toHaveProperty("checkpoint");
    const cp2 = (cp2Res as { checkpoint: CommunityCheckpoint }).checkpoint;
    expect(cp2.handovers.length).toBeLessThanOrEqual(COMMUNITY_LIMITS.handovers);
    expect(verifyCommunityCheckpoint(cp2, alice.session.id, { prevCheckpoint: cp1 })).toHaveProperty("checkpoint");
    expect(await alice.session.applyCheckpoint(clone(cp2))).toHaveProperty("checkpoint");
    expect(await bob.session.applyCheckpoint(clone(cp2))).toHaveProperty("checkpoint");
  });

  it("accepts older departures refilling a 512-capped out window after rejoins and re-signs pre-checkpoint metadata", async () => {
    setVerifyFastPath(nativeVerify);
    const alice = createIdentity(), bob = createIdentity(), entry = createIdentity();
    const nonce = toBase64Url(new Uint8Array(16).fill(24));
    const g = communityGroupId(alice.pubKeyZ32, nonce);
    const chain: CommunityCommit[] = [];
    let cur = makeStep(g, null, null, { k: "create", by: alice.pubKeyZ32, x: entry.pubKeyZ32, n: nonce }, alice.seed, 100, true);
    chain.push(cur.commit);
    cur = makeStep(g, cur.commit, cur.roster, { k: "add", by: alice.pubKeyZ32, s: bob.pubKeyZ32 }, alice.seed, 101, true);
    chain.push(cur.commit);

    const departedMembers = Array.from({ length: 530 }, () => createIdentity());
    for (const m of departedMembers) {
      cur = makeStep(g, cur.commit, cur.roster, { k: "add", by: alice.pubKeyZ32, s: m.pubKeyZ32 }, alice.seed, cur.commit.ts + 1, true);
      chain.push(cur.commit);
      cur = makeStep(g, cur.commit, cur.roster, { k: "remove", by: alice.pubKeyZ32, s: m.pubKeyZ32 }, alice.seed, cur.commit.ts + 1, true);
      chain.push(cur.commit);
    }
    const cp1Res = createCommunityCheckpoint({ commits: chain, adminSeed: alice.seed, ts: cur.commit.ts + 1 });
    if ("error" in cp1Res) throw new Error(cp1Res.error);
    const cp1 = cp1Res.checkpoint;

    const tail: CommunityCommit[] = [];
    for (let i = 520; i < 530; i++) {
      cur = makeStep(g, cur.commit, cur.roster, { k: "add", by: alice.pubKeyZ32, s: departedMembers[i]!.pubKeyZ32 }, alice.seed, cur.commit.ts + 1, true);
      chain.push(cur.commit);
      tail.push(cur.commit);
    }
    const cp2Res = createCommunityCheckpoint({ commits: chain, adminSeed: alice.seed, ts: cur.commit.ts + 1 });
    if ("error" in cp2Res) throw new Error(cp2Res.error);
    const cp2 = cp2Res.checkpoint;

    const bobState: CommunityState = {
      id: g, name: "Out Window", profile: "group-community/1", seedB64: bob.seedB64, createdAt: 100,
      checkpoint: clone(cp1), chain: [clone(cp1.commit), ...clone(tail)], side: [], secrets: {},
      entry: { key: entry.pubKeyZ32, seedB64: entry.seedB64 }, rv: toBase64Url(new Uint8Array(32).fill(9)),
      status: "active", seq: 0, seqH: communityCommitHash(cur.commit), seen: {}, nicks: {}, store: [], pendingLeaves: [],
    };
    const bobSession = new CommunitySession(bobState, silentHooks);
    expect(await bobSession.applyCheckpoint(clone(cp2))).toHaveProperty("checkpoint");
    expect(bobSession.wasRemoved(departedMembers[10]!.pubKeyZ32)).toBe(true);
    expect(bobSession.wasRemoved(departedMembers[525]!.pubKeyZ32)).toBe(false);

    // Also verify admin metadata re-signing on applyCheckpoint + metaAuthor across a compacted handover.
    const net = new MiniNet();
    const a = net.create("a");
    const b = await net.admit(a, "b");
    const cMetaChanges: { by: string | undefined; name?: string | null }[] = [];
    const cId = createIdentity();
    const cWelcome = await a.session.admit(cId.pubKeyZ32, Date.now() + 10);
    await net.settle();
    const cJoin = CommunitySession.join({ g: a.session.id, host: a.session.entryKey }, cWelcome.slice(0, -1), cWelcome[cWelcome.length - 1], cId.seedB64, Date.now() + 10);
    if ("error" in cJoin) throw new Error(cJoin.error);
    const c = new CommunitySession(clone(cJoin.state), {
      ...silentHooks,
      metaChanged: (by, change) => { cMetaChanges.push({ by, name: change.name }); },
    });

    const t0 = Date.now() + 100;
    await a.session.rename("Alice First", t0);
    await net.settle();
    for (const f of (a.session as unknown as { metaFor: (to: string, tag: unknown) => { frame: CommunityFrame }[] }).metaFor(c.myKey, "")) {
      await c.handle(a.session.myKey, clone(f.frame));
    }
    cMetaChanges.length = 0;

    // Carol goes offline while Alice renames to "Alice Final" and transfers admin to Bob; Bob rotates and checkpoints.
    await a.session.rename("Alice Final", t0 + 10);
    await net.settle();
    await a.session.transferAdmin(b.session.myKey, t0 + 20);
    await net.settle();
    await b.session.rotate(t0 + 30);
    await net.settle();

    for (const commit of b.session.state.chain.slice(c.state.chain.length)) {
      await c.handle(b.session.myKey, { t: "group-commit", v: 2, g: b.session.id, commit: clone(commit) });
    }
    const topH = b.session.topHash;
    const sealedTop = (b.session as unknown as { state: CommunityState }).state.secrets[topH]!;
    (c.state.secrets as Record<string, string>)[topH] = sealedTop;

    const cpMetaRes = b.session.createCheckpoint(b.session.epoch, t0 + 40);
    if ("error" in cpMetaRes) throw new Error(cpMetaRes.error);
    expect(await b.session.applyCheckpoint(clone(cpMetaRes.checkpoint))).toHaveProperty("checkpoint");
    // Admin re-signed meta onto the compacted tip (`>= cp.e`) during applyCheckpoint!
    expect(b.session.state.meta?.e).toBe(b.session.epoch);
    expect(await c.applyCheckpoint(clone(cpMetaRes.checkpoint))).toHaveProperty("checkpoint");

    const hand = (b.session as unknown as { metaFor: (to: string, tag: unknown) => { frame: CommunityFrame }[] }).metaFor(c.myKey, `${c.state.meta!.e}.${c.state.meta!.r}`);
    expect(hand.length).toBeGreaterThan(0);
    for (const item of hand) await c.handle(b.session.myKey, clone(item.frame));
    expect(c.name).toBe("Alice Final");
    expect(cMetaChanges).toEqual([{ by: undefined, name: "Alice Final" }]);
  });
});
