// covers: headless.identities
import { describe, expect, it, vi } from "vitest";
import type { EngineState } from "@ghostly/browser/shared/types";
import { callApi, type ApiContext } from "../src/api";
import { EXIT } from "../src/errors";
import { ghostly, home } from "./support/cli";

/**
 * `identity add ssh` with no key (the usage shows `[subject]`: a signer that runs here brings its own) answered
 * `bad_request`, exit 1, where a missing argument is a usage error, exit 2; a one-shot opened the profile and started
 * every saved chat first. Now a usage error, refused before the profile opens; the socket's `identity.add` says it too.
 */
function fake() {
  const node = {
    getState: () => ({ links: [], groups: [], settings: {}, transport: {}, identityProofs: [] }) as unknown as EngineState,
    beginIdentityProof: vi.fn(), completeIdentityProof: vi.fn(), cancelIdentityProof: vi.fn(),
  };
  const ctx = { runtime: { server: { node }, paths: { name: "default" } }, hub: { emit: () => {}, emitLive: () => {}, onEvent: () => () => {}, onState: () => () => {}, lastSeq: 0, replay: () => [] }, mode: "daemon", version: "test" } as unknown as ApiContext;
  return { ctx, node };
}

const DOMAIN = "Domain takes a subject, its domain (example.com): ghostly identity add domain <subject>";
const SSH = "SSH key takes a subject, its public key (ssh-ed25519 AAAA… (or SHA256:…)): ghostly identity add ssh <subject>";

describe("identity add with no subject for a proof made in two steps", () => {
  it("the socket's identity.add refuses it as a usage error, before the engine is asked", async () => {
    const { ctx, node } = fake();
    await expect(callApi(ctx, "identity.add", { provider: "domain" })).rejects.toMatchObject({ code: "usage", message: DOMAIN });
    await expect(callApi(ctx, "identity.add", { provider: "domain", signer: "https" })).rejects.toMatchObject({ code: "usage", message: DOMAIN });
    await expect(callApi(ctx, "identity.add", { provider: "ssh" })).rejects.toMatchObject({ code: "usage", message: SSH });
    expect(EXIT.usage).toBe(2);
    expect(node.beginIdentityProof).not.toHaveBeenCalled();
  });

  it("the CLI refuses it with exit 2 before the profile opens", async () => {
    const dir = home("identity-add-subject");
    // A profile that is not there: what gets past the check fails as that.
    const add = (...args: string[]) => ghostly(["--home", dir, "--profile", "absent", "identity", "add", ...args]);
    for (const [args, message] of [[["domain"], DOMAIN], [["domain", "--signer", "dns"], DOMAIN], [["ssh"], SSH], [["ssh", "--days", "30"], SSH]] as const) {
      const result = await add(...args);
      expect({ args, code: result.code, json: result.json }).toMatchObject({ args, code: 2, json: { error: { code: "usage", message } } });
    }
    // A signer that brings its own subject (NIP-46), one that needs the app, or a subject given: not this refusal.
    for (const args of [["nostr"], ["oidc"], ["nostr", "--signer", "nip07"], ["ssh", `SHA256:${"A".repeat(43)}`], ["nope"]]) {
      const result = await add(...args);
      expect({ args, message: (result.json.error as { message?: string } | undefined)?.message }).not.toMatchObject({ message: expect.stringContaining("takes a subject") });
      expect(result.code, JSON.stringify(result.json)).not.toBe(0);
    }
  }, 120_000);
});
