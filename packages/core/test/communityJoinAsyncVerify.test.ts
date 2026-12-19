// covers: groups.community.join
import { afterEach, describe, expect, it } from "vitest";
import { createIdentity, identityFromSeedB64, setAsyncVerifyFastPath } from "../src/identity";
import { toZ32 } from "../src";
import { CommunitySession, verifyCommunityChain, verifyCommunityChainPaced, type CommunityState } from "../src/groupCommunity";

/*
 * Someone joining by the link checks every commit of the group's membership history: one signature each, up to 2,048.
 * A page checks them with its WebCrypto (`verifyAsync`), as it checks a community's message frames: noble's check took
 * ~2.5 ms a commit, a join into a history of 1,900 commits ~5 s of the page's thread on a desktop and more on a phone.
 */

const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
const hooks = { save: async (_: CommunityState) => {}, broadcast: () => 0, direct: () => {}, addressed: () => {}, message: () => {}, changed: () => {} };

/** Node's WebCrypto, as a page's, counting the signers it was asked about. */
const asked: string[] = [];
const subtle = async (sig: Uint8Array, msg: Uint8Array, key: Uint8Array) => {
  asked.push(toZ32(key));
  const imported = await crypto.subtle.importKey("raw", new Uint8Array(key), { name: "Ed25519" }, false, ["verify"]);
  return crypto.subtle.verify({ name: "Ed25519" }, imported, new Uint8Array(sig), new Uint8Array(msg));
};

afterEach(() => { setAsyncVerifyFastPath(null); asked.length = 0; });

/** A community whose admin let in and took out `churn` people, and the frames that let one more in. */
async function history(churn: number) {
  const admin = new CommunitySession(CommunitySession.create("Town"), hooks);
  for (let i = 0; i < churn; i++) {
    const key = createIdentity().pubKeyZ32;
    await admin.admit(key);
    await admin.remove(key);
  }
  const seedB64 = createIdentity().seedB64;
  const frames = clone(await admin.admit(identityFromSeedB64(seedB64).pubKeyZ32));
  return { admin, seedB64, pieces: frames.slice(0, -1) as unknown[], welcome: frames[frames.length - 1] as unknown };
}

describe("joining a community by its link on a page", () => {
  it("checks the signature of each commit of the history by the host's async check", async () => {
    const { admin, seedB64, pieces, welcome } = await history(20);
    setAsyncVerifyFastPath(subtle);
    const joined = await CommunitySession.joinPaced({ g: admin.id, host: admin.entryKey }, pieces, welcome, seedB64);
    if ("error" in joined) throw new Error(joined.error);
    expect(joined.state.chain.length).toBe(admin.state.chain.length);
    expect(asked.length).toBeGreaterThanOrEqual(admin.state.chain.length);
    expect(new Set(asked)).toEqual(new Set([admin.myKey]));
  });

  it("still refuses a history with a commit whose signature does not hold, wherever it is", async () => {
    const { admin, seedB64, pieces, welcome } = await history(6);
    setAsyncVerifyFastPath(subtle);
    const length = admin.state.chain.length;
    for (const at of [0, 5, length - 1]) {
      const p = clone(pieces) as { commits?: { sig: string }[] }[], w = clone(welcome) as { commits: { sig: string }[] };
      // The pieces carry the history's start, the welcome its end.
      const commits = [...p.flatMap(piece => piece.commits ?? []), ...w.commits];
      expect(commits.length).toBe(length);
      const sig = commits[at].sig;
      commits[at].sig = sig[0] + (sig[1] === "A" ? "B" : "A") + sig.slice(2);
      const joined = await CommunitySession.joinPaced({ g: admin.id, host: admin.entryKey }, p, w, seedB64);
      expect(joined).toEqual({ error: "Membership commit signature is invalid" });
    }
  });

  it("refuses a bad signature in a slice before the last, in a history checked over many slices", { timeout: 60_000 }, async () => {
    const { admin } = await history(300);
    setAsyncVerifyFastPath(subtle);
    const chain = clone(admin.state.chain);
    expect(chain.length).toBe(602);
    const sig = chain[0].sig;
    chain[0].sig = sig[0] + (sig[1] === "A" ? "B" : "A") + sig.slice(2);
    // 602 commits take several 5 ms slices: the first one's answers are read at its pause, not at the end.
    expect(await verifyCommunityChainPaced(chain, admin.id)).toEqual({ error: "Membership commit signature is invalid" });
  });

  it("says what the sync check says of a bad signature before a commit that breaks another rule", async () => {
    const { admin } = await history(6);
    setAsyncVerifyFastPath(subtle);
    const chain = clone(admin.state.chain);
    const sig = chain[1].sig;
    chain[1].sig = sig[0] + (sig[1] === "A" ? "B" : "A") + sig.slice(2);
    chain[chain.length - 1].m = "0".repeat(64);
    const sync = verifyCommunityChain(clone(chain), admin.id);
    expect(sync).toEqual({ error: "Membership commit signature is invalid" });
    expect(await verifyCommunityChainPaced(clone(chain), admin.id)).toEqual(sync);
  });
});
