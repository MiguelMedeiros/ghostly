// covers: headless.identities
import { describe, expect, it, vi } from "vitest";
import type { EngineState } from "@ghostly/browser/shared/types";
import type { InAppSigner } from "@ghostly/browser/proofs/contract";
import { IDENTITY_PROVIDERS } from "@ghostly/browser/proofs/registry";
import { callApi, type ApiContext } from "../src/api";
import { ghostly, home } from "./support/cli";

/**
 * `identity add` read only the names its signer's fields list: `--field nope=1` to ssh-keygen (which takes none), a
 * misspelt `--field bunkr=…` next to NIP-46's `bunker`, or such a `--stdin` line, was dropped without a word (exit 0
 * and a draft for SSH; for NIP-46 only the required field then reported missing pointed at it). Now a usage error
 * (exit 2) naming the field and the signer's own, with the nearest one; the socket's `identity.add` refuses it too.
 */
const BUNKER = `bunker://${"a".repeat(64)}?relay=wss://relay.test`;
const KEY = `SHA256:${"A".repeat(43)}`;

function fake() {
  const node = {
    getState: () => ({ links: [], groups: [], settings: {}, transport: {}, identityProofs: [] }) as unknown as EngineState,
    beginIdentityProof: vi.fn(async () => ({ draftId: "d1", binding: {} })), completeIdentityProof: vi.fn(), cancelIdentityProof: vi.fn(),
  };
  const ctx = { runtime: { server: { node }, paths: { name: "default" } }, hub: { emit: () => {}, emitLive: () => {}, onEvent: () => () => {}, onState: () => () => {}, lastSeq: 0, replay: () => [] }, mode: "daemon", version: "test" } as unknown as ApiContext;
  return { ctx, node };
}

const inApp = (provider: string, id: string) => IDENTITY_PROVIDERS.find((p) => p.id === provider)!.signers.find((s) => s.id === id) as InAppSigner<unknown>;

describe("identity add with a field its signer does not take", () => {
  it("the socket's identity.add refuses it as a usage error naming the field and the signer's, before anything runs", async () => {
    const { ctx, node } = fake();
    const nip46 = vi.spyOn(inApp("nostr", "nip46"), "run"), nip05 = vi.spyOn(inApp("domain", "nip05-nip46"), "run");
    try {
      await expect(callApi(ctx, "identity.add", { provider: "ssh", subject: KEY, signer: "ssh-keygen", fields: { nope: "1" } })).rejects.toMatchObject({
        code: "usage", message: "ssh-keygen takes no --field, not nope",
      });
      await expect(callApi(ctx, "identity.add", { provider: "nostr", fields: { bunkr: BUNKER } })).rejects.toMatchObject({
        code: "usage", message: "Remote signer (NIP-46) has no field bunkr (did you mean bunker? its fields: bunker)",
      });
      await expect(callApi(ctx, "identity.add", { provider: "domain", signer: "nip05-nip46", fields: { domian: "example.com", bunker: BUNKER } })).rejects.toMatchObject({
        code: "usage", message: "NIP-05 with a remote signer has no field domian (did you mean domain? its fields: domain, bunker)",
      });
      // Two of them: both named, and no guess.
      await expect(callApi(ctx, "identity.add", { provider: "nostr", fields: { bunker: BUNKER, relay: "wss://x", user: "me" } })).rejects.toMatchObject({
        code: "usage", message: "Remote signer (NIP-46) has no fields relay, user (its fields: bunker)",
      });
      // A secret-looking word in the name's place is described, never printed back.
      const nsec = `nsec1${"q".repeat(58)}`;
      const refused = await callApi(ctx, "identity.add", { provider: "nostr", fields: { [nsec]: "x", bunker: BUNKER } }).catch((error: Error) => error);
      expect(refused).toMatchObject({ code: "usage" });
      expect((refused as Error).message).not.toContain(nsec);
      expect(nip46).not.toHaveBeenCalled();
      expect(nip05).not.toHaveBeenCalled();
      expect(node.beginIdentityProof).not.toHaveBeenCalled();
    } finally { nip46.mockRestore(); nip05.mockRestore(); }
  });

  it("the fields a signer takes still go to it, and a tool's proof without one still begins", async () => {
    const { ctx, node } = fake();
    const run = vi.spyOn(inApp("domain", "nip05-nip46"), "run").mockRejectedValue(new Error("stopped here"));
    try {
      await expect(callApi(ctx, "identity.add", { provider: "domain", signer: "nip05-nip46", fields: { domain: "example.com", bunker: BUNKER } })).rejects.toMatchObject({ details: { rawError: "stopped here" } });
      expect(run.mock.calls[0][0].values).toEqual({ domain: "example.com", bunker: BUNKER });
    } finally { run.mockRestore(); }
    await callApi(ctx, "identity.add", { provider: "ssh", subject: KEY, signer: "ssh-keygen", fields: {} }).catch(() => undefined);
    expect(node.beginIdentityProof).toHaveBeenCalledTimes(1);
  });

  it("the CLI refuses it with exit 2 before the profile opens, from --field and from --stdin lines", async () => {
    const dir = home("identity-add-fields");
    // A profile that is not there: what gets past the check fails as that, never reaching a signer.
    const add = (args: string[], input = "") => ghostly(["--home", dir, "--profile", "absent", "identity", "add", ...args], { input });
    const cases: [string[], string, string][] = [
      [["ssh", KEY, "--signer", "ssh-keygen", "--field", "nope=1"], "", "ssh-keygen takes no --field, not nope"],
      [["nostr", "--field", "bunkr=x"], "", "Remote signer (NIP-46) has no field bunkr (did you mean bunker? its fields: bunker)"],
      [["domain", "--signer", "nip05-nip46", "--field", "domian=example.com", "--stdin"], `bunker=${BUNKER}\n`, "NIP-05 with a remote signer has no field domian (did you mean domain? its fields: domain, bunker)"],
      [["domain", "--signer", "nip05-nip46", "--stdin"], `domain=example.com\nbunkr=${BUNKER}\n`, "NIP-05 with a remote signer has no field bunkr (did you mean bunker? its fields: domain, bunker)"],
    ];
    for (const [args, input, message] of cases) {
      const result = await add(args, input);
      expect({ args, code: result.code, json: result.json }).toMatchObject({ args, code: 2, json: { error: { code: "usage", message } } });
      expect(JSON.stringify(result.json)).not.toContain("a".repeat(64));
    }
    const valid = await add(["domain", "--signer", "nip05-nip46", "--stdin"], `domain=example.com\nbunker=${BUNKER}\n`);
    expect(valid.json).toMatchObject({ error: { code: "not_found" } });
    expect(JSON.stringify(valid.json)).not.toMatch(/has no field|takes no --field/);
  }, 120_000);
});
