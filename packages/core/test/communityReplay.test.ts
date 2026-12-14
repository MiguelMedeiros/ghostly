// covers: groups.community.leave
import { describe, expect, it, vi } from "vitest";
import { createIdentity, identityFromSeedB64, sign } from "../src/identity";
import { toBase64Url } from "../src/bytes";
import { confirmationTag, epochKeys, newEpochSecret } from "../src/groupCrypto";
import {
  COMMUNITY_LIMITS, CommunitySession, communityCommitHash, communityRoster, communityUntaggedHash, leaveStatement, rosterHash, shortHash, signCommunity,
  type CommunityCommit, type CommunityState,
} from "../src/groupCommunity";
import type { Roster } from "../src/groupCommits";

const verified = vi.hoisted(() => ({ calls: 0 }));
vi.mock("../src/identity", async importOriginal => {
  const actual = await importOriginal<typeof import("../src/identity")>();
  return { ...actual, verify: (...args: Parameters<typeof actual.verify>) => { verified.calls++; return actual.verify(...args); } };
});

const hooks = { save: async () => {}, broadcast: () => 0, direct: () => {}, addressed: () => {}, message: () => {}, changed: () => {} };

/** A community whose members came in and left again, one after the other, past the window of rosters kept. */
function leftOverTime(members: number, stays?: string): { state: CommunityState; first: string } {
  const state = CommunitySession.create("Ghosts", 1);
  const admin = identityFromSeedB64(state.seedB64);
  let parent = state.chain[0], roster: Roster = [[admin.pubKeyZ32, "admin"]];
  const next = (fields: Partial<CommunityCommit> & Pick<CommunityCommit, "k">) => {
    const base = { v: 2 as const, g: state.id, e: parent.e + 1, p: communityCommitHash(parent), by: admin.pubKeyZ32, ts: 2, ...fields };
    roster = communityRoster(roster, base)!;
    const d = { ...base, m: rosterHash(roster) } as Omit<CommunityCommit, "sig" | "c">;
    parent = signCommunity({ ...d, c: confirmationTag(epochKeys(newEpochSecret(), state.id, d.e).confirm, communityUntaggedHash(d)) }, admin.seed);
    state.chain.push(parent);
  };
  let first = "";
  if (stays) next({ k: "add", s: stays });
  for (let i = 0; i < members; i++) {
    const member = createIdentity();
    first ||= member.pubKeyZ32;
    next({ k: "add", s: member.pubKeyZ32 });
    next({ k: "leave", s: member.pubKeyZ32, ls: toBase64Url(sign(leaveStatement(state.id, member.pubKeyZ32), member.seed)) });
  }
  return { state, first };
}

describe("a stored community chain", () => {
  it("replays at start, and for an epoch older than the window, without checking its leave statements again", () => {
    const { state, first } = leftOverTime(COMMUNITY_LIMITS.window);
    // A side commit off epoch 2 (after `first` left), older than the window: its parent's roster is replayed, not kept.
    const admin = identityFromSeedB64(state.seedB64), parent = state.chain[2], roster: Roster = [[admin.pubKeyZ32, "admin"]];
    const s = createIdentity().pubKeyZ32;
    const base = { v: 2 as const, g: state.id, e: 3, p: communityCommitHash(parent), k: "add" as const, by: admin.pubKeyZ32, s, m: rosterHash(communityRoster(roster, { k: "add", by: admin.pubKeyZ32, s, g: state.id })!), ts: 3 };
    const side = signCommunity({ ...base, c: confirmationTag(epochKeys(newEpochSecret(), state.id, 3).confirm, communityUntaggedHash(base)) }, admin.seed);
    state.side.push(side);
    verified.calls = 0;
    const session = new CommunitySession(state, hooks);
    expect(session.roster).toEqual(roster);
    expect(session.wasRemoved(first)).toBe(true);
    expect(session.commitByShort(3, shortHash(communityCommitHash(side)))?.commit).toEqual(side);
    // The side commit came from outside the stored main branch: its own signature is checked, and nothing else.
    expect(verified.calls).toBe(1);
  });

  it("tells who could read an old epoch from one replay of it, not one from the start for every message asked about", () => {
    const veteran = createIdentity().pubKeyZ32;
    const { state, first } = leftOverTime(4 * COMMUNITY_LIMITS.window, veteran);
    // And someone let in last.
    const admin = identityFromSeedB64(state.seedB64), late = createIdentity().pubKeyZ32, top = state.chain[state.chain.length - 1];
    const base = { v: 2 as const, g: state.id, e: top.e + 1, p: communityCommitHash(top), k: "add" as const, by: admin.pubKeyZ32, s: late, ts: 3 };
    const d = { ...base, m: rosterHash(communityRoster(state.chain.reduce<Roster | null>((r, c) => communityRoster(r, c, true), null), base)!) };
    state.chain.push(signCommunity({ ...d, c: confirmationTag(epochKeys(newEpochSecret(), state.id, d.e).confirm, communityUntaggedHash(d)) }, admin.seed));
    const reads = { n: 0 };
    state.chain = new Proxy(state.chain, { get: (chain, k, r) => { if (typeof k === "string" && /^\d+$/.test(k)) reads.n++; return Reflect.get(chain, k, r) as unknown; } });
    const session = new CommunitySession(state, hooks);
    const ids = Array.from({ length: 16 }, (_, j) => {
      const commit = state.chain[2 + 2 * (j * 7 % 100)];
      return `${veteran}:${commit.e}:${shortHash(communityCommitHash(commit))}:1`;
    });
    reads.n = 0; verified.calls = 0;
    // A member in the roster all along asks again and again for files of epochs past the window: every answer holds.
    for (let round = 0; round < 25; round++) for (const id of ids) expect(session.couldRead(veteran, id)).toBe(true);
    expect(verified.calls).toBe(0);
    expect(reads.n).toBeLessThan(state.chain.length + 8 * 25 * ids.length);
    // Someone who left since, or came in after, could not.
    expect(session.couldRead(first, ids[0])).toBe(false);
    expect(session.couldRead(late, ids[0])).toBe(false);
    expect(session.couldRead(late, `${veteran}:${session.top.e}:${shortHash(session.topHash)}:1`)).toBe(true);
  });

  it("replays an old epoch's roster only for a signed commit after it, and from a marker a window below at most", async () => {
    const veteran = createIdentity();
    const { state } = leftOverTime(8 * COMMUNITY_LIMITS.window, veteran.pubKeyZ32);
    const admin = identityFromSeedB64(state.seedB64);
    const reads = { n: 0 };
    state.chain = new Proxy(state.chain, { get: (chain, k, r) => { if (typeof k === "string" && /^\d+$/.test(k)) reads.n++; return Reflect.get(chain, k, r) as unknown; } });
    const session = new CommunitySession(state, hooks);
    /** A commit after main commit `i`: an add by `by`, signed by `seed` (or carrying a junk signature). */
    const after = (i: number, by: string, seed?: Uint8Array) => {
      const parent = state.chain[i], s = createIdentity().pubKeyZ32;
      const base = { v: 2 as const, g: state.id, e: parent.e + 1, p: communityCommitHash(parent), k: "add" as const, by, s, m: rosterHash([[by, "member"], [s, "member"]]), ts: 3 };
      const d = { ...base, c: confirmationTag(epochKeys(newEpochSecret(), state.id, base.e).confirm, communityUntaggedHash(base)) };
      return seed ? signCommunity(d, seed) : { ...d, sig: toBase64Url(new Uint8Array(64).fill(7)) };
    };
    const old = Array.from({ length: 40 }, (_, j) => 2 + 12 * j);
    const frame = (commit: unknown) => ({ t: "group-commit", v: 2, g: state.id, commit });

    // Anyone on an edge names old commits of the main branch, with junk signatures: nothing is replayed.
    reads.n = 0;
    for (const i of old) expect(await session.handle(admin.pubKeyZ32, frame(after(i, veteran.pubKeyZ32)))).toBe(false);
    expect(reads.n).toBeLessThan(4 * old.length);

    // A member signs them (they break the rules, so none is taken): each replay is a window long at most, not from the start.
    reads.n = 0;
    for (const i of old) expect(await session.handle(admin.pubKeyZ32, frame(after(i, veteran.pubKeyZ32, veteran.seed)))).toBe(false);
    expect(reads.n).toBeLessThan(old.length * (COMMUNITY_LIMITS.window + 8));

    // A member's commit after an old epoch that keeps the rules is still taken in, checked against the roster then.
    const parent = state.chain[old[20]], then = state.chain.slice(0, old[20] + 1).reduce<Roster | null>((r, c) => communityRoster(r, c, true), null);
    const base = { v: 2 as const, g: state.id, e: parent.e + 1, p: communityCommitHash(parent), k: "add" as const, by: veteran.pubKeyZ32, s: createIdentity().pubKeyZ32, ts: 3 };
    const d = { ...base, m: rosterHash(communityRoster(then, base)!) };
    const signed = signCommunity({ ...d, c: confirmationTag(epochKeys(newEpochSecret(), state.id, d.e).confirm, communityUntaggedHash(d)) }, veteran.seed);
    expect(await session.handle(admin.pubKeyZ32, frame(signed))).toBe(true);
    expect(session.commitByShort(signed.e, shortHash(communityCommitHash(signed)))?.commit).toEqual(signed);
  });
});
