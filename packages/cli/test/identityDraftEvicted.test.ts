// covers: headless.identities
import "fake-indexeddb/auto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { emptyIdentityLedger } from "@ghostly/core";
import type { EngineState } from "@ghostly/browser/shared/types";
import { IdentityProofs } from "@ghostly/browser/engine/identities";
import type { IdentityProofProvider, InAppSigner } from "@ghostly/browser/proofs/contract";
import { IDENTITY_PROVIDERS } from "@ghostly/browser/proofs/registry";
import { callApi, type ApiContext } from "../src/api";
import { asCliError, EXIT } from "../src/errors";

/**
 * The engine keeps one pool of drafts, four at most, for the proofs made in two steps (`identity add` then `identity
 * complete`) and for the in-app ones (a NIP-46 signer, Pubky) alike. An in-app `identity add` that began its draft made
 * the engine drop its oldest one, which the CLI still promised: `identity complete` of it failed as `engine` ("This proof
 * was started too long ago"), on every retry, minutes after it was made.
 */

/** A domain proof is checked as published without a lookup: the drafts are what is tested here, not the DNS. */
const PROVIDERS: IdentityProofProvider[] = IDENTITY_PROVIDERS.map((p) => p.id !== "domain" ? p : {
  ...p, verify: async (statement) => ({ subject: statement.binding.subject, source: "Checked by the test" }),
});
const signerOf = (provider: string, id: string) => IDENTITY_PROVIDERS.find((p) => p.id === provider)!.signers.find((s) => s.id === id) as InAppSigner<unknown>;
const BOB = "b".repeat(64);
const BUNKER = `bunker://${"c".repeat(64)}?relay=wss://relay.example.com`;
const GONE = { code: "not_found", message: "No such draft here: it is kept by the daemon that made it, for 30 minutes and while fewer than 4 newer ones wait" };
const SUBJECTS = ["one.example.com", "two.example.com", "three.example.com", "four.example.com"];

function daemon() {
  const engine = new IdentityProofs({
    ledger: () => undefined, updateLedger: async () => emptyIdentityLedger(), channel: () => undefined, keys: () => ({}), linkIds: () => [],
    online: () => true, emit: () => {}, publish: async () => {}, resolve: async () => null,
    fetcher: async () => { throw new Error("No network in this test"); },
  }, () => PROVIDERS);
  const complete = vi.spyOn(engine, "complete");
  const node = {
    getState: () => ({ links: [], groups: [], settings: {}, transport: {}, identityProofs: [] }) as unknown as EngineState,
    identities: engine,
    beginIdentityProof: (params: Parameters<IdentityProofs["begin"]>[0]) => engine.begin(params),
    completeIdentityProof: (params: Parameters<IdentityProofs["complete"]>[0]) => engine.complete(params),
    cancelIdentityProof: (params: Parameters<IdentityProofs["cancel"]>[0]) => engine.cancel(params),
  };
  const ctx = { runtime: { server: { node }, paths: { name: "default" } }, hub: { emit: () => {}, emitLive: () => {}, onEvent: () => () => {}, onState: () => () => {}, lastSeq: 0, replay: () => [] }, mode: "daemon", version: "test" } as unknown as ApiContext;
  const add = async (subject: string) => (await callApi(ctx, "identity.add", { provider: "domain", subject, signer: "dns" }) as { draft: string }).draft;
  const finish = (draft: string) => callApi(ctx, "identity.complete", { draft });
  /** What the command prints and exits with for a refusal, as main.ts gives it. */
  const refusal = async (draft: string) => { const error = asCliError(await finish(draft).then(() => undefined, (e: unknown) => e)); return { json: error.toJSON(), exit: EXIT[error.code] }; };
  return { ctx, engine, complete, add, finish, refusal };
}

/** A NIP-46 signer that holds Bob's key, and refuses to sign (`sign`): the add fails after its draft began. */
function nip46(sign: () => Promise<unknown>) {
  return vi.spyOn(signerOf("nostr", "nip46"), "run").mockImplementation((_, work) => work({ subject: async () => BOB, sign }));
}
const nostrAdd = (ctx: ApiContext) => callApi(ctx, "identity.add", { provider: "nostr", fields: { bunker: BUNKER } });

afterEach(() => { vi.restoreAllMocks(); });

describe("a two-step draft the engine dropped for an in-app identity add", () => {
  it("answers not_found in the NO_DRAFT words, every time, and the three others still complete", async () => {
    const { ctx, complete, add, finish, refusal } = daemon();
    const drafts = [];
    for (const subject of SUBJECTS) drafts.push(await add(subject));
    nip46(async () => { throw new Error("The signer refused"); });
    await expect(nostrAdd(ctx)).rejects.toThrow("The signer refused");

    await expect(refusal(drafts[0])).resolves.toEqual({ json: GONE, exit: 3 });
    // Again, and to cancel it: the same answer, never the engine's.
    await expect(refusal(drafts[0])).resolves.toEqual({ json: GONE, exit: 3 });
    await expect(callApi(ctx, "identity.cancel", { draft: drafts[0] })).rejects.toMatchObject(GONE);
    // The CLI dropped it when the engine did: the engine was never asked for it.
    expect(complete).not.toHaveBeenCalled();

    for (const [i, draft] of drafts.entries()) if (i > 0) await expect(finish(draft)).resolves.toMatchObject({ done: true, proof: { provider: "domain", subject: SUBJECTS[i] } });
    expect(complete).toHaveBeenCalledTimes(3);
  });

  it("an in-app add refused before its draft began drops nothing", async () => {
    const { ctx, add, finish } = daemon();
    const drafts = [];
    for (const subject of SUBJECTS) drafts.push(await add(subject));
    // A signer holding another key than the subject given: refused before the engine is asked for a draft.
    nip46(async () => ({}));
    await expect(callApi(ctx, "identity.add", { provider: "nostr", subject: "a".repeat(64), fields: { bunker: BUNKER } })).rejects.toMatchObject({ code: "bad_request" });
    // A Pubky sign-in that gave up before it signed in.
    const pubky = IDENTITY_PROVIDERS.find((p) => p.id === "pubky")!.signers.find((s) => s.kind === "in-app") as InAppSigner<unknown>;
    vi.spyOn(pubky, "run").mockRejectedValue(new Error("stopped here"));
    await expect(callApi(ctx, "identity.add", { provider: "pubky" })).rejects.toThrow("stopped here");

    for (const draft of drafts) await expect(finish(draft)).resolves.toMatchObject({ done: true });
  });

  it("a draft the engine dropped while another in-app add was waiting answers not_found too", async () => {
    const { ctx, engine, add, finish, refusal } = daemon();
    const drafts = [];
    for (const subject of SUBJECTS.slice(0, 3)) drafts.push(await add(subject));
    // The first in-app add waits on its signer with its draft begun: four in the engine, three here.
    let release!: () => void;
    const waiting = new Promise<never>((_, reject) => { release = () => reject(new Error("The first signer refused")); });
    const begin = vi.spyOn(engine, "begin");
    const run = nip46(() => waiting);
    const first = nostrAdd(ctx);
    await vi.waitFor(() => expect(begin).toHaveBeenCalledTimes(1));
    // The second one's draft makes the engine drop the oldest two-step draft, which the CLI cannot tell from here.
    run.mockImplementation((_, work) => work({ subject: async () => BOB, sign: async () => { throw new Error("The second signer refused"); } }));
    await expect(nostrAdd(ctx)).rejects.toThrow("The second signer refused");

    await expect(refusal(drafts[0])).resolves.toEqual({ json: GONE, exit: 3 });
    await expect(refusal(drafts[0])).resolves.toEqual({ json: GONE, exit: 3 });
    await expect(callApi(ctx, "identity.cancel", { draft: drafts[0] })).rejects.toMatchObject(GONE);

    release();
    await expect(first).rejects.toThrow("The first signer refused");
    for (const draft of drafts.slice(1)) await expect(finish(draft)).resolves.toMatchObject({ done: true });
  });
});
