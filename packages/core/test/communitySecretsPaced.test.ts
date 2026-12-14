import { describe, expect, it } from "vitest";
import { createIdentity, identityFromSeedB64 } from "../src/identity";
import { CommunitySession, type CommunityState } from "../src/groupCommunity";
// covers: groups.community.catch-up, groups.community.join

/*
 * A member back after the group moved on asks for what it missed, and the answer seals to it every secret of the window
 * it lacks: one X25519 agreement each, ~1 ms in JavaScript on a desktop CPU, several times that on a phone. A member that
 * knocks again (its welcome was lost) is sealed every secret from its admission on, the same way. After 63 admissions
 * that was 100 to 130 ms in one go on the answering member's page, a hub answering each member back in turn. Sealed a
 * slice at a time, the thread runs what waits between slices, as a commit's fresh secret is (communityCommitPaced).
 */

const hooks = { save: async (_state: CommunityState) => {}, broadcast: () => 0, direct: () => {}, addressed: () => {}, message: () => {}, changed: () => {} };

/** The page's other tasks while `work` runs: how many turns they had, and the longest the thread was away. */
async function turnsDuring<T>(work: () => Promise<T>): Promise<{ result: T; turns: number; longest: number; total: number }> {
  let turns = 0, last = performance.now(), longest = 0, running = true;
  const channel = new MessageChannel();
  channel.port1.onmessage = () => {
    const now = performance.now();
    longest = Math.max(longest, now - last);
    last = now;
    turns++;
    if (running) channel.port2.postMessage(null);
  };
  const started = performance.now();
  channel.port2.postMessage(null);
  const result = await work();
  const total = performance.now() - started;
  longest = Math.max(longest, performance.now() - last);
  running = false;
  channel.port1.close();
  return { result, turns, longest, total };
}

/** Alice, the admin, and Bob, who syncs once and is away while Alice lets 63 people in (derived epochs, one secret each). */
async function awayWhileAdmitting() {
  const direct: { to: string; frame: { t: string; secrets?: unknown[] } }[] = [];
  const alice = new CommunitySession(CommunitySession.create("Town"), { ...hooks, direct: (to: string, frame: { t: string }) => { direct.push({ to, frame }); } });
  const seedB64 = createIdentity().seedB64, bobKey = identityFromSeedB64(seedB64).pubKeyZ32;
  const frames = await alice.admit(bobKey);
  const joined = CommunitySession.join({ g: alice.id, host: alice.entryKey }, frames.slice(0, -1), frames[frames.length - 1], seedB64);
  if ("error" in joined) throw new Error(joined.error);
  const bob = new CommunitySession(joined.state, hooks);
  const sync = bob.syncFrame();
  for (let i = 0; i < 63; i++) await alice.admit(createIdentity().pubKeyZ32);
  direct.length = 0;
  return { alice, bob, sync, direct };
}

describe("a community member sealing many secrets to one member", { timeout: 60_000 }, () => {
  it("lets the thread go while its catch-up answer seals the secrets the member lacks, and the member gets them all", async () => {
    const { alice, bob, sync, direct } = await awayWhileAdmitting();
    const { turns, longest, total } = await turnsDuring(() => alice.handle(bob.myKey, sync));
    const secrets = direct.filter(d => d.to === bob.myKey && d.frame.t === "group-secrets").flatMap(d => d.frame.secrets ?? []);
    expect(secrets).toHaveLength(63);
    for (const d of direct) await bob.handle(alice.myKey, d.frame);
    expect(bob.topHash).toBe(alice.topHash);
    expect(bob.canSend).toBe(true);
    // 63 agreements: about a hundred milliseconds, in slices of a few each.
    expect(turns).toBeGreaterThan(4);
    expect(longest).toBeLessThan(total / 4);
  });

  it("lets the thread go while a welcome sent again seals every secret since the admission, and it still opens", async () => {
    const { alice, bob } = await awayWhileAdmitting();
    const { result: frames, turns, longest, total } = await turnsDuring(() => alice.rewelcome(bob.myKey));
    const welcome = frames[frames.length - 1] as { secrets: unknown[] };
    expect(welcome.secrets).toHaveLength(64);
    const joined = CommunitySession.join({ g: alice.id, host: alice.entryKey }, frames.slice(0, -1), welcome, bob.state.seedB64);
    if ("error" in joined) throw new Error(joined.error);
    expect(new CommunitySession(joined.state, hooks).canSend).toBe(true);
    expect(turns).toBeGreaterThan(4);
    expect(longest).toBeLessThan(total / 4);
  });
});
