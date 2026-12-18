import { describe, expect, it, vi } from "vitest";
import type { EngineState, LinkView } from "@ghostly/browser/shared/types";
import { callApi, type ApiContext } from "../src/api";
import { chatViewOf, identitiesOf } from "./support/chatView";
// covers: headless.identities

/**
 * `identity share` in a chat whose contact's app said, in its hello, which kinds of identity it verifies: a proof of
 * another kind went to the engine and was answered as shared, and the contact's app then refused it. The app's picker
 * refuses it up front, and so does this, with nothing sent. Not yet said (no hello on this channel) still goes ahead.
 */
function fake(contactProviders: string[] | undefined) {
  const links = [{ id: "chat-alice", label: "Alice", peerNick: "alice", peerPubKeyZ32: "o".repeat(51) + "y", profile: "paired-chat/1", identities: { support: true, contactProviders, shared: [], received: [] } }] as unknown as LinkView[];
  const proof = { id: "proof-1", provider: "ssh", subject: "SHA256:APpjezBCijqp3JaMAb6DJ/NEb1Moe9dJ3HsRIAYltnA", expiresAt: Date.now() / 1000 + 3600 };
  const node = {
    chatView: chatViewOf,
    getState: () => ({ links, groups: [], settings: {}, transport: {}, identityProofs: [proof] }) as unknown as EngineState,
    get identities() { return identitiesOf(this); },
    shareIdentityProof: vi.fn(async (_: { linkId: string; id: string }): Promise<void> => {}),
  };
  const ctx = { runtime: { server: { node }, paths: { name: "default" } }, hub: { onEvent: () => () => {}, onState: () => () => {}, lastSeq: 0, replay: () => [] }, mode: "daemon", version: "test" } as unknown as ApiContext;
  return { ctx, node };
}

describe("identity share of a kind the contact's app cannot verify", () => {
  it("is refused in the app's words, and nothing is shared", async () => {
    const { ctx, node } = fake(["domain", "nostr"]);
    await expect(callApi(ctx, "identity.share", { chat: "alice", id: "proof-1" })).rejects.toMatchObject({
      code: "refused",
      message: "Your contact's app cannot verify SSH key yet, so this proof is not shown to them: share another kind (ghostly identity list)",
    });
    expect(node.shareIdentityProof).not.toHaveBeenCalled();
  });

  it("goes to the engine when the contact's app verifies it, or has not said what it verifies", async () => {
    for (const providers of [["domain", "ssh"], undefined]) {
      const { ctx, node } = fake(providers);
      expect(await callApi(ctx, "identity.share", { chat: "alice", id: "proof-1" })).toEqual({ chat: "chat-alice", shared: "proof-1" });
      expect(node.shareIdentityProof).toHaveBeenCalledWith({ linkId: "chat-alice", id: "proof-1" });
    }
  });
});
