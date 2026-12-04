import { describe, expect, it, vi } from "vitest";
import type { EngineState, LinkView } from "@ghostly/browser/shared/types";
import { callApi, type ApiContext } from "../src/api";
import { chatViewOf, identitiesOf } from "./support/chatView";
// covers: headless.identities

/**
 * `identity share` of a proof past its end: the engine refuses it in the app's words ("Make a new proof in your
 * profile"), which reached a script as `engine`, a Ghostly failure. It is a refusal, said with the command that makes a
 * new proof, and nothing is sent.
 */
function fake(expiresAt: number) {
  const links = [{ id: "chat-alice", label: "Alice", peerNick: "alice", peerPubKeyZ32: "o".repeat(51) + "y", profile: "paired-chat/1" }] as unknown as LinkView[];
  const node = {
    chatView: chatViewOf,
    getState: () => ({ links, groups: [], settings: {}, transport: {}, identityProofs: [{ id: "proof-1", provider: "ssh", expiresAt }] }) as unknown as EngineState,
    get identities() { return identitiesOf(this); },
    shareIdentityProof: vi.fn(async (_: { linkId: string; id: string }): Promise<void> => { throw new Error("This identity has expired. Make a new proof in your profile."); }),
  };
  const ctx = { runtime: { server: { node }, paths: { name: "default" } }, hub: { onEvent: () => () => {}, onState: () => () => {}, lastSeq: 0, replay: () => [] }, mode: "daemon", version: "test" } as unknown as ApiContext;
  return { ctx, node };
}

describe("identity share of an expired proof", () => {
  it("is refused with the command that makes a new one, and nothing is shared", async () => {
    const { ctx, node } = fake(Date.parse("2026-12-05T06:58:56Z") / 1000);
    vi.useFakeTimers({ now: Date.parse("2026-12-06T00:00:00Z"), toFake: ["Date"] });
    try {
      await expect(callApi(ctx, "identity.share", { chat: "alice", id: "proof-1" })).rejects.toMatchObject({
        code: "refused",
        message: "This proof expired at 2026-12-05T06:58:56Z, so it is not shown to a contact: make a new one (ghostly identity add ssh) and share that",
      });
    } finally { vi.useRealTimers(); }
    expect(node.shareIdentityProof).not.toHaveBeenCalled();
  });

  it("goes to the engine while the proof holds", async () => {
    const { ctx, node } = fake(Date.now() / 1000 + 3600);
    node.shareIdentityProof.mockResolvedValueOnce(undefined);
    expect(await callApi(ctx, "identity.share", { chat: "alice", id: "proof-1" })).toEqual({ chat: "chat-alice", shared: "proof-1" });
    expect(node.shareIdentityProof).toHaveBeenCalledWith({ linkId: "chat-alice", id: "proof-1" });
  });
});
