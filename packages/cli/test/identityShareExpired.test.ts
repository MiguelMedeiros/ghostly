import { afterEach, describe, expect, it, vi } from "vitest";
import type { EngineState, LinkView } from "@ghostly/browser/shared/types";
import { callApi, type ApiContext } from "../src/api";
import { checkIdentityAdd } from "../src/identities";
import { chatViewOf, identitiesOf } from "./support/chatView";
// covers: headless.identities

/**
 * `identity share` of a proof past its end: the engine refuses it in the app's words ("Make a new proof in your
 * profile"), which reached a script as `engine`, a Ghostly failure. It is a refusal, said with how to make a new proof
 * (an `identity add` line that runs, or the app for a sign-in), and nothing is sent.
 */
const END = Date.parse("2026-12-05T06:58:56Z") / 1000;
function fake(proof: { provider: string; subject: string; expiresAt: number }) {
  const links = [{ id: "chat-alice", label: "Alice", peerNick: "alice", peerPubKeyZ32: "o".repeat(51) + "y", profile: "paired-chat/1" }] as unknown as LinkView[];
  const node = {
    chatView: chatViewOf,
    getState: () => ({ links, groups: [], settings: {}, transport: {}, identityProofs: [{ id: "proof-1", ...proof }] }) as unknown as EngineState,
    get identities() { return identitiesOf(this); },
    shareIdentityProof: vi.fn(async (_: { linkId: string; id: string }): Promise<void> => { throw new Error("This identity has expired. Make a new proof in your profile."); }),
  };
  const ctx = { runtime: { server: { node }, paths: { name: "default" } }, hub: { onEvent: () => () => {}, onState: () => () => {}, lastSeq: 0, replay: () => [] }, mode: "daemon", version: "test" } as unknown as ApiContext;
  return { ctx, node };
}
/** The refusal `identity share` gives at `now` (seconds), and whether the engine was asked. */
async function refusal(proof: { provider: string; subject: string; expiresAt: number }, now: number) {
  const { ctx, node } = fake(proof);
  vi.useFakeTimers({ now: now * 1000, toFake: ["Date"] });
  const error = await callApi(ctx, "identity.share", { chat: "alice", id: "proof-1" }).then(() => undefined, (e: unknown) => e as { code: string; message: string });
  vi.useRealTimers();
  return { error, asked: node.shareIdentityProof.mock.calls.length > 0 };
}
afterEach(() => { vi.useRealTimers(); });

describe("identity share of an expired proof", () => {
  const ssh = { provider: "ssh", subject: "SHA256:APpjezBCijqp3JaMAb6DJ/NEb1Moe9dJ3HsRIAYltnA", expiresAt: END };

  it("is refused from its very end, as the engine refuses it, with an identity add line that runs, and nothing is shared", async () => {
    for (const now of [END, END + 86_400]) {
      const { error, asked } = await refusal(ssh, now);
      expect(error).toMatchObject({
        code: "refused",
        message: `This proof expired at 2026-12-05T06:58:56Z, so it is not shown to a contact: make a new one (ghostly identity add ssh ${ssh.subject}) and share that`,
      });
      expect(asked).toBe(false);
    }
  });

  it("names a line each two-step provider takes as it is: its subject given", async () => {
    for (const proof of [ssh, { provider: "did", subject: "did:key:z6MkhaXgBZDvotDkL5257faiztiGiC2QtKLGpbnnEGta2doK", expiresAt: END }, { provider: "bitcoin", subject: "tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx", expiresAt: END }]) {
      const { error } = await refusal(proof, END + 1);
      const line = /\(ghostly identity add (\S+) (\S+)\)/.exec(error!.message)!;
      expect([line[1], line[2]]).toEqual([proof.provider, proof.subject]);
      // As a one-shot `identity add` checks it before the profile opens: no usage error (a missing subject was one).
      expect(() => checkIdentityAdd(line[1]!, undefined, line[2], {})).not.toThrow();
    }
  });

  it("sends a sign-in proof, which no signer here makes, to the app", async () => {
    const { error } = await refusal({ provider: "oidc", subject: "https://accounts.example|alice", expiresAt: END }, END + 1);
    expect(error).toMatchObject({ code: "refused", message: "This proof expired at 2026-12-05T06:58:56Z, so it is not shown to a contact: make a new one in the app and share that" });
  });

  it("goes to the engine while the proof holds", async () => {
    const { ctx, node } = fake({ ...ssh, expiresAt: Date.now() / 1000 + 3600 });
    node.shareIdentityProof.mockResolvedValueOnce(undefined);
    expect(await callApi(ctx, "identity.share", { chat: "alice", id: "proof-1" })).toEqual({ chat: "chat-alice", shared: "proof-1" });
    expect(node.shareIdentityProof).toHaveBeenCalledWith({ linkId: "chat-alice", id: "proof-1" });
  });
});
