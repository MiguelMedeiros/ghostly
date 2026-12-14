import { describe, expect, it, vi } from "vitest";
import { IdentityCheckUnavailable } from "@ghostly/core";
import { DomainCheckError } from "@ghostly/browser/proofs/domain";
import type { EngineState, LinkView } from "@ghostly/browser/shared/types";
import { callApi, type ApiContext } from "../src/api";
import { asCliError } from "../src/errors";
import { checkIdentityAdd } from "../src/identities";
import { chatViewOf, identitiesOf } from "./support/chatView";
// covers: headless.identities

/**
 * What `identity complete` and `identity recheck` answer when the engine could not check a proof, or the person's proof
 * was refused: each was `engine` (exit 1), a Ghostly failure a bot retries. A check that could not run (the engine's
 * IdentityCheckUnavailable, or no network) is `unavailable`, try again later; a record that is not up yet and a profile
 * that holds as many proofs as it can are `refused`. Exit 1 either way.
 */
function fake(expiresAt = 4_102_444_800) {
  const links = [{ id: "chat-alice", label: "Alice", peerNick: "alice", peerPubKeyZ32: "o".repeat(51) + "y", profile: "paired-chat/1",
    identities: { support: true, shared: [], received: [{ id: "their-proof", provider: "github", subject: "alice", status: "verified" }] } }] as unknown as LinkView[];
  const node = {
    chatView: chatViewOf,
    getState: () => ({ links, groups: [], settings: {}, transport: {}, identityProofs: [{ id: "proof-1", provider: "nostr", subject: "npub1alice", expiresAt }] }) as unknown as EngineState,
    get identities() { return identitiesOf(this); },
    beginIdentityProof: vi.fn(async ({ provider, subject }: { provider: string; subject: string }) => ({
      draftId: "draft-1", binding: { v: 1, provider, subject, key: "y".repeat(52), issuedAt: 1_800_000_000, expiresAt: 1_800_086_400, nonce: "A".repeat(22) },
    })),
    completeIdentityProof: vi.fn(), cancelIdentityProof: vi.fn(), recheckIdentityProof: vi.fn(), shareIdentityProof: vi.fn(),
  };
  const ctx = { runtime: { server: { node }, paths: { name: "default" } }, hub: { emit: () => {}, onEvent: () => () => {}, onState: () => () => {}, lastSeq: 0, replay: () => [] }, mode: "daemon", version: "test" } as unknown as ApiContext;
  return { ctx, node };
}

/** `identity complete` of a DNS proof whose engine check throws `thrown`, as a bot sees it. */
async function complete(thrown: Error) {
  const { ctx, node } = fake();
  const added = await callApi(ctx, "identity.add", { provider: "domain", subject: "example.com" }) as { draft: string };
  node.completeIdentityProof.mockRejectedValueOnce(thrown);
  return callApi(ctx, "identity.complete", { draft: added.draft }).then(() => undefined, (error: unknown) => asCliError(error).toJSON());
}

describe("identity complete and recheck, when the proof could not be checked or was refused", () => {
  it("a record that is not up yet is refused, in the engine's words", async () => {
    const why = "No Ghostly TXT record at _ghostly.example.com (DNS changes can take a few minutes)";
    expect(await complete(new DomainCheckError(why))).toEqual({ code: "refused", message: why });
  });

  it("a check that could not run is unavailable", async () => {
    for (const why of ["github.com could not be reached: fetch failed", "Offline: this identity cannot be checked now"]) {
      expect(await complete(new IdentityCheckUnavailable(why))).toEqual({ code: "unavailable", message: why });
    }
  });

  it("a profile that holds as many proofs as it can is refused, with how to make room", async () => {
    expect(await complete(new Error("Remove an identity first"))).toEqual({ code: "refused", message: "Remove an identity first (ghostly identity list, then ghostly identity remove <id>)" });
  });

  it("a recheck offline, or one the provider did not answer, is unavailable", async () => {
    for (const thrown of [new Error("Offline: turn the network on to check again"), new IdentityCheckUnavailable("No relay answered")]) {
      const { ctx, node } = fake();
      node.recheckIdentityProof.mockRejectedValueOnce(thrown);
      const error = await callApi(ctx, "identity.recheck", { chat: "alice", id: "their-proof" }).then(() => undefined, (e: unknown) => asCliError(e).toJSON());
      expect(error).toEqual({ code: "unavailable", message: thrown.message });
    }
  });

  it("any other refusal of the evidence keeps the engine's code", async () => {
    expect(await complete(new Error("The signature does not match the statement"))).toEqual({ code: "engine", message: "The signature does not match the statement" });
  });
});

describe("identity share of an expired Nostr proof", () => {
  it("names an identity add line that runs here: the remote signer and its link on stdin", async () => {
    const { ctx } = fake(1_700_000_000);
    const error = await callApi(ctx, "identity.share", { chat: "alice", id: "proof-1" }).then(() => undefined, (e: unknown) => e as { code: string; message: string });
    expect(error).toMatchObject({
      code: "refused",
      message: "This proof expired at 2023-11-14T22:13:20Z, so it is not shown to a contact: make a new one (ghostly identity add nostr npub1alice --signer nip46 --stdin, with the signer connection link as a bunker=... line) and share that",
    });
    // As a one-shot `identity add` checks it before the profile opens, with the line the hint says to give on stdin.
    expect(() => checkIdentityAdd("nostr", "nip46", "npub1alice", { bunker: "bunker://x" })).not.toThrow();
  });
});
