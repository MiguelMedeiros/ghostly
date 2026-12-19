import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { npubEncode } from "nostr-tools/nip19";
import { describe, expect, it, vi } from "vitest";
import { IdentityCheckUnavailable } from "@ghostly/core";
import type { EngineState } from "@ghostly/browser/shared/types";
import { SignerTimeout, type InAppSigner } from "@ghostly/browser/proofs/contract";
import { IDENTITY_PROVIDERS } from "@ghostly/browser/proofs/registry";
import { callApi, type ApiContext } from "../src/api";
import { asCliError, EXIT } from "../src/errors";
import { EventHub, type GhostlyEvent } from "../src/events";
import { identityWaitLines } from "../src/identityWait";
// @ts-expect-error Native fixture is deliberately directly executable JavaScript.
import { startTestBunker } from "../../browser/test/helpers/nostrBunker.mjs";
// covers: headless.identities

/**
 * Only the signers that run in this process count as headless. A NIP-07 extension and an AT Protocol sign-in window
 * live in the app's page: `identity providers` listed them as headless, and `identity add nostr` picked NIP-07 by
 * default, so a bunker given with `--field` was never used and the command failed with "No NIP-07 signer in this window".
 */
function fake() {
  const node = {
    getState: () => ({ links: [], groups: [], settings: {}, transport: {}, identityProofs: [] }) as unknown as EngineState,
    beginIdentityProof: vi.fn(), completeIdentityProof: vi.fn(), cancelIdentityProof: vi.fn(),
  };
  const ctx = { runtime: { server: { node }, paths: { name: "default" } }, hub: { emit: () => {}, onEvent: () => () => {}, onState: () => () => {}, lastSeq: 0, replay: () => [] }, mode: "daemon", version: "test" } as unknown as ApiContext;
  return { ctx, node };
}

type Providers = { providers: { id: string; signers: { id: string; headless: boolean }[] }[] };
const headless = (list: Providers, provider: string) => Object.fromEntries(list.providers.find((p) => p.id === provider)!.signers.map((s) => [s.id, s.headless]));

describe("identity signers on Node", () => {
  it("lists a signer that needs the app's page as not headless", async () => {
    const list = await callApi(fake().ctx, "identity.providers", {}) as Providers;
    expect(headless(list, "nostr")).toEqual({ nip07: false, nip46: true });
    expect(headless(list, "domain")).toEqual({ dns: true, https: true, "nip05-nip07": false, "nip05-nip46": true });
    expect(Object.values(headless(list, "atproto"))).toEqual([false, false]);
    expect(Object.values(headless(list, "oidc"))).toEqual([false, false, false]);
    expect(headless(list, "ssh")).toEqual({ "ssh-keygen": true });
  });

  it("a Nostr proof takes the remote signer by default, and asks for its link", async () => {
    const { ctx, node } = fake();
    await expect(callApi(ctx, "identity.add", { provider: "nostr" })).rejects.toMatchObject({
      code: "usage", message: "Remote signer (NIP-46) needs bunker (Signer connection link): give it on stdin (--stdin, a bunker=... line), or --field bunker=...",
    });
    expect(node.beginIdentityProof).not.toHaveBeenCalled();
  });

  // It named the field ("needs bunker (Signer connection link)") but not how to give it, as `bad_request` (exit 1).
  it("a signer's missing field names how to give it, stdin first for a secret, as a usage error", async () => {
    const { ctx, node } = fake();
    await expect(callApi(ctx, "identity.add", { provider: "domain", signer: "nip05-nip46" })).rejects.toMatchObject({
      code: "usage", message: "NIP-05 with a remote signer needs domain (Domain): give it with --field domain=..., or on stdin (--stdin, a domain=... line)",
    });
    await expect(callApi(ctx, "identity.add", { provider: "domain", signer: "nip05-nip46", fields: { domain: "example.com" } })).rejects.toMatchObject({
      code: "usage", message: "NIP-05 with a remote signer needs bunker (Signer connection link): give it on stdin (--stdin, a bunker=... line), or --field bunker=...",
    });
    expect(EXIT.usage).toBe(2);
    expect(node.beginIdentityProof).not.toHaveBeenCalled();
  });

  // A link that is not a bunker:// URL is the user's mistake: it ended as `engine`, a Ghostly failure to a script.
  it("refuses a malformed bunker link as a bad request naming the field, before the signer runs", async () => {
    const { ctx, node } = fake();
    const signers = [["nostr", "nip46", {}], ["domain", "nip05-nip46", { domain: "example.com" }]] as const;
    for (const [provider, id, fields] of signers) {
      const signer = IDENTITY_PROVIDERS.find((p) => p.id === provider)!.signers.find((s) => s.id === id) as InAppSigner<unknown>;
      const run = vi.spyOn(signer, "run");
      try {
        await expect(callApi(ctx, "identity.add", { provider, signer: id, fields: { ...fields, bunker: "not-a-link" } })).rejects.toMatchObject({
          code: "bad_request", message: "bunker (Signer connection link): Enter a bunker:// connection URL from your signer",
        });
        await expect(callApi(ctx, "identity.add", { provider, signer: id, fields: { ...fields, bunker: "bunker://x?secret=s3cret" } })).rejects.toMatchObject({
          code: "bad_request", message: "bunker (Signer connection link): Invalid bunker connection URL",
        });
        expect(run).not.toHaveBeenCalled();
      } finally { run.mockRestore(); }
    }
    expect(node.beginIdentityProof).not.toHaveBeenCalled();
  });

  it("a signer named that needs the app's page is refused, naming the one that runs here", async () => {
    const { ctx } = fake();
    await expect(callApi(ctx, "identity.add", { provider: "nostr", signer: "nip07" })).rejects.toMatchObject({
      code: "unavailable", message: "Browser extension (NIP-07) needs a browser window: make this proof in the app (here: --signer nip46)",
    });
    await expect(callApi(ctx, "identity.add", { provider: "atproto", fields: { handle: "alice.test" } })).rejects.toMatchObject({
      code: "unavailable", message: "Bluesky / AT Protocol: this kind of proof needs a browser window, make it in the app",
    });
    // It read "Account at a provider proofs need a browser window": the label put before "proofs".
    await expect(callApi(ctx, "identity.add", { provider: "oidc", subject: "alice@example.com" })).rejects.toMatchObject({
      code: "unavailable", message: "Account at a provider: this kind of proof needs a browser window, make it in the app",
    });
  });

  it("refuses a subject the provider cannot read, or more days than it allows, before the engine is asked", async () => {
    const { ctx, node } = fake();
    await expect(callApi(ctx, "identity.add", { provider: "ssh", subject: "not-a-key", signer: "ssh-keygen" })).rejects.toMatchObject({
      code: "bad_request", message: "Paste your public key (the one line in ~/.ssh/id_ed25519.pub) or its SHA256: fingerprint",
    });
    await expect(callApi(ctx, "identity.add", { provider: "ssh", subject: `SHA256:${"A".repeat(43)}`, signer: "ssh-keygen", days: 400 })).rejects.toMatchObject({
      code: "bad_request", message: "days must be a whole number from 1 to 365",
    });
    // A part of a day got past this to the engine's own check ("Choose between 1 and 365 days", engine).
    await expect(callApi(ctx, "identity.add", { provider: "ssh", subject: `SHA256:${"A".repeat(43)}`, signer: "ssh-keygen", days: 1.5 })).rejects.toMatchObject({
      code: "bad_request", message: "days must be a whole number from 1 to 365",
    });
    expect(node.beginIdentityProof).not.toHaveBeenCalled();
  });

  // It said "subject is required", the API's parameter, to `ghostly identity add domain` (the usage shows [subject]);
  // then `bad_request` (exit 1), where a missing <provider> or signer field is a usage error (exit 2).
  it("asks for a missing subject in the provider's words, and where it goes, as a usage error", async () => {
    const { ctx, node } = fake();
    await expect(callApi(ctx, "identity.add", { provider: "domain" })).rejects.toMatchObject({
      code: "usage", message: "Domain takes a subject, its domain (example.com): ghostly identity add domain <subject>",
    });
    // A placeholder with its own parentheses read "(ssh-ed25519 AAAA… (or SHA256:…))".
    await expect(callApi(ctx, "identity.add", { provider: "ssh" })).rejects.toMatchObject({
      code: "usage", message: "SSH key takes a subject, its public key (ssh-ed25519 AAAA…, or SHA256:…): ghostly identity add ssh <subject>",
    });
    await expect(callApi(ctx, "identity.add", { provider: "did" })).rejects.toMatchObject({
      code: "usage", message: "DID takes a subject, its did (did:key:z6Mk… or did:web:example.com): ghostly identity add did <subject>",
    });
    expect(node.beginIdentityProof).not.toHaveBeenCalled();
  });

  /**
   * `identity add <provider> [subject]` with a signer that runs here and brings its own subject dropped the subject:
   * NIP-05 asked for `--field domain` after the domain was given, and Nostr made a proof of whatever key the signer
   * held, exit 0, though another npub was named.
   */
  describe("a subject given to a signer that runs here", () => {
    const signerOf = (provider: string, id: string) => IDENTITY_PROVIDERS.find((p) => p.id === provider)!.signers.find((s) => s.id === id) as InAppSigner<unknown>;
    const ALICE = "a".repeat(64), BOB = "b".repeat(64);
    // A link the bunker check takes: the signer itself is stubbed, so it never connects.
    const BUNKER = `bunker://${"c".repeat(64)}?relay=wss://relay.example.com`;

    it("is NIP-05's domain, as --field domain is", async () => {
      const { ctx, node } = fake();
      await expect(callApi(ctx, "identity.add", { provider: "domain", signer: "nip05-nip46", subject: "example.com" })).rejects.toMatchObject({
        code: "usage", message: "NIP-05 with a remote signer needs bunker (Signer connection link): give it on stdin (--stdin, a bunker=... line), or --field bunker=...",
      });
      const seen: Record<string, string>[] = [];
      const run = vi.spyOn(signerOf("domain", "nip05-nip46"), "run").mockImplementation(async (sctx) => { seen.push({ ...sctx.values }); throw new Error("stopped here"); });
      try {
        await expect(callApi(ctx, "identity.add", { provider: "domain", signer: "nip05-nip46", subject: "example.com", fields: { bunker: BUNKER } })).rejects.toMatchObject({ details: { rawError: "stopped here" } });
        await expect(callApi(ctx, "identity.add", { provider: "domain", signer: "nip05-nip46", subject: "example.com", fields: { domain: "example.com", bunker: BUNKER } })).rejects.toMatchObject({ details: { rawError: "stopped here" } });
        await expect(callApi(ctx, "identity.add", { provider: "domain", signer: "nip05-nip46", subject: "example.com", fields: { domain: "other.org", bunker: BUNKER } })).rejects.toMatchObject({
          code: "usage", message: "Two domains: \"example.com\" as <subject>, \"other.org\" as --field domain; give one",
        });
        // The same domain written another way is one domain, as the provider reads it.
        await expect(callApi(ctx, "identity.add", { provider: "domain", signer: "nip05-nip46", subject: "Example.COM", fields: { domain: "example.com", bunker: BUNKER } })).rejects.toMatchObject({ details: { rawError: "stopped here" } });
        // A link or key typed as the subject (or the field) is refused in the provider's words, never printed back.
        const SECRET = `${BUNKER}&secret=TOPSECRET123`, NSEC = `nsec1${"q".repeat(58)}`;
        for (const [subject, domain] of [[SECRET, "example.com"], ["example.com", SECRET], [NSEC, "example.com"]]) {
          const refused = await callApi(ctx, "identity.add", { provider: "domain", signer: "nip05-nip46", subject, fields: { domain, bunker: BUNKER } }).catch((error: unknown) => error);
          expect(refused).toMatchObject({ code: "bad_request" });
          expect((refused as Error).message).not.toContain("TOPSECRET123");
          expect((refused as Error).message).not.toContain("nsec1");
        }
      } finally { run.mockRestore(); }
      expect(seen).toEqual([{ domain: "example.com", bunker: BUNKER }, { domain: "example.com", bunker: BUNKER }, { domain: "Example.COM", bunker: BUNKER }]);
      expect(node.beginIdentityProof).not.toHaveBeenCalled();
    });

    it("is checked against the key a Nostr signer holds before anything is signed", async () => {
      const { ctx, node } = fake();
      node.beginIdentityProof.mockImplementation(async ({ provider, subject }: { provider: string; subject: string }) => ({
        draftId: "d1", binding: { v: 1, provider, subject, key: "y".repeat(52), issuedAt: 1_800_000_000, expiresAt: 1_800_086_400, nonce: "A".repeat(22) },
      }));
      node.completeIdentityProof.mockResolvedValue({ id: "p1", provider: "nostr", subject: BOB, verified: true, issuedAt: 1, expiresAt: 2, sharedWith: [] });
      const sign = vi.fn(async () => ({}));
      const run = vi.spyOn(signerOf("nostr", "nip46"), "run").mockImplementation((_, work) => work({ subject: async () => BOB, sign }));
      try {
        await expect(callApi(ctx, "identity.add", { provider: "nostr", subject: npubEncode(ALICE), fields: { bunker: BUNKER } })).rejects.toMatchObject({
          code: "bad_request", message: `Remote signer (NIP-46) holds nostr:${npubEncode(BOB)}, not nostr:${npubEncode(ALICE)}: nothing was signed`,
        });
        expect(node.beginIdentityProof).not.toHaveBeenCalled();
        expect(sign).not.toHaveBeenCalled();
        // One the provider cannot read, before the signer is asked.
        await expect(callApi(ctx, "identity.add", { provider: "nostr", subject: "npub1nope", fields: { bunker: BUNKER } })).rejects.toMatchObject({
          code: "bad_request", message: "Enter a Nostr public key: npub1… or 64 hex characters",
        });
        expect(run).toHaveBeenCalledTimes(1);
        // Its own key, as an npub or in hex: the proof is made.
        await expect(callApi(ctx, "identity.add", { provider: "nostr", subject: npubEncode(BOB), fields: { bunker: BUNKER } })).resolves.toMatchObject({ done: true });
        await expect(callApi(ctx, "identity.add", { provider: "nostr", subject: BOB.toUpperCase(), fields: { bunker: BUNKER } })).resolves.toMatchObject({ done: true });
      } finally { run.mockRestore(); }
      expect(node.beginIdentityProof).toHaveBeenCalledTimes(2);
      expect(node.beginIdentityProof).toHaveBeenCalledWith({ provider: "nostr", subject: BOB });
    });
  });

  /**
   * A bunker link whose relay nothing answers on, and a signer that refuses the link's connect (a wrong secret): both
   * ended as `engine` in nostr-tools' or the signer's raw words ("nostr-tools/nip46: subscription to the remote signer
   * was closed", "Not authorized"), with no next step. The person's link or signer, not a Ghostly failure.
   */
  describe("a remote signer that cannot be reached or refuses the link", () => {
    const signers = [["nostr", "nip46", {}], ["domain", "nip05-nip46", { domain: "example.com" }]] as const;

    it("a relay nothing answers on is unavailable, naming the relay and the way out", async () => {
      const fixture = await startTestBunker(0);
      const { port } = fixture;
      const bunker = fixture.bunker;
      await fixture.close();
      for (const [provider, signer, fields] of signers) {
        const { ctx, node } = fake();
        const error = await callApi(ctx, "identity.add", { provider, signer, fields: { ...fields, bunker }, timeout: 30 }).then(() => undefined, (e: unknown) => e);
        expect(asCliError(error).toJSON(), provider).toEqual({
          code: "unavailable",
          message: `Could not reach the remote signer through its relay (ws://127.0.0.1:${port}): check the relay in the bunker link, or make a new link in your signer`,
          details: { rawError: expect.stringMatching(/^nostr-tools\/nip46: /) },
        });
        expect(node.beginIdentityProof).not.toHaveBeenCalled();
      }
    });

    it("a signer that refuses the connect is refused, with the signer's words behind it", async () => {
      const fixture = await startTestBunker(0);
      try {
        for (const [provider, signer, fields] of signers) {
          const { ctx, node } = fake();
          const bunker = fixture.bunker.replace("secret=isolated-test-only", "secret=wrong");
          const error = await callApi(ctx, "identity.add", { provider, signer, fields: { ...fields, bunker }, timeout: 30 }).then(() => undefined, (e: unknown) => e);
          expect(asCliError(error).toJSON(), provider).toEqual({
            code: "refused",
            message: "The remote signer refused the request: approve Ghostly in your signer, or make a new link there",
            details: { rawError: "Not authorized" },
          });
          expect(EXIT.refused).toBe(1);
          expect(node.beginIdentityProof).not.toHaveBeenCalled();
        }
      } finally { await fixture.close(); }
    });
  });

  // The link or code a signer waits on holds the request's secret: it went into the event journal, kept on disk and
  // replayed to every `listen` that came later.
  it("reports a signer's approval link to the listeners live, never to the journal or a replay", async () => {
    const { ctx } = fake();
    const hub = new EventHub(join(mkdtempSync(join(tmpdir(), "ghostly-approval-")), "events.jsonl"), () => 1000, "approval");
    (ctx as unknown as { hub: EventHub }).hub = hub;
    const live: GhostlyEvent[] = [];
    hub.onEvent((e) => live.push(e));
    hub.emit("daemon.started", "daemon.started:1");
    const signer = IDENTITY_PROVIDERS.find((p) => p.id === "nostr")!.signers.find((s) => s.id === "nip46") as InAppSigner<unknown>;
    const run = vi.spyOn(signer, "run").mockImplementation(async (sctx) => {
      sctx.onAuthUrl("https://bunker.test/auth?secret=s3cret");
      sctx.onApproval?.({ qr: { value: "pubkyauth://signin?secret=s3cret", label: "Scan" }, notes: [] });
      throw new Error("stopped here");
    });
    try {
      await expect(callApi(ctx, "identity.add", { provider: "nostr", fields: { bunker: `bunker://${"a".repeat(64)}?relay=wss://relay.test` } })).rejects.toMatchObject({ details: { rawError: "stopped here" } });
    } finally { run.mockRestore(); }
    expect(live.filter((e) => e.type === "identity.approval").map((e) => e.url ?? e.qr)).toEqual(["https://bunker.test/auth?secret=s3cret", "pubkyauth://signin?secret=s3cret"]);
    expect(JSON.stringify(hub.replay(0))).not.toContain("s3cret");
    expect(hub.replay(0).map((e) => e.type)).toEqual(["daemon.started"]);
  });

  /**
   * `identity add` wrote every `identity.progress`/`identity.approval` of the daemon to stderr as JSON: a terminal read
   * event lines, and two proofs waiting on one daemon each printed the other's "approve now" and approval link.
   */
  it("each identity add tells only its own signer's wait, in words on a terminal and as JSON on a pipe", async () => {
    const { ctx } = fake();
    const hub = new EventHub(join(mkdtempSync(join(tmpdir(), "ghostly-wait-")), "events.jsonl"), () => 1000, "wait");
    (ctx as unknown as { hub: EventHub }).hub = hub;
    const heard: GhostlyEvent[] = [];
    hub.onEvent((e) => heard.push(e));
    const pubky = IDENTITY_PROVIDERS.find((p) => p.id === "pubky")!.signers.find((s) => s.kind === "in-app") as InAppSigner<unknown>;
    const whos = ["A", "B"];
    const run = vi.spyOn(pubky, "run").mockImplementation(async (sctx) => {
      const who = whos.shift() ?? "?";
      sctx.onProgress(`${who}: approve in Pubky Ring.`);
      sctx.onApproval?.({ qr: { value: `pubkyauth://signin?secret=${who}`, label: "Or scan with Pubky Ring" }, notes: ["The code is your request: scan it yourself, and do not share it."] });
      throw new Error("stopped here");
    });
    try {
      await expect(callApi(ctx, "identity.add", { provider: "pubky", request: "call-a" })).rejects.toThrow("stopped here");
      await expect(callApi(ctx, "identity.add", { provider: "pubky", request: "call-b" })).rejects.toThrow("stopped here");
    } finally { run.mockRestore(); }
    const said = (request: string, terminal: boolean) => heard.map((e) => identityWaitLines(e, request, terminal)).join("");
    expect(said("call-a", true)).toBe([
      "ghostly: A: approve in Pubky Ring.",
      "ghostly: Approve the request with this code (Scan with Pubky Ring):",
      "pubkyauth://signin?secret=A",
      "ghostly: The code is your request: scan it yourself, and do not share it.",
      "",
    ].join("\n"));
    expect(said("call-b", true)).not.toMatch(/A: approve|secret=A/);
    expect(said("call-b", true)).toContain("pubkyauth://signin?secret=B\n");
    const piped = said("call-a", false).trim().split("\n").map((line) => JSON.parse(line) as GhostlyEvent);
    expect(piped.map((e) => [e.type, e.request, e.message ?? e.qr])).toEqual([
      ["identity.progress", "call-a", "A: approve in Pubky Ring."], ["identity.approval", "call-a", "pubkyauth://signin?secret=A"],
    ]);
    // A NIP-46 signer's page to approve on: the link alone on its line.
    expect(identityWaitLines({ seq: 1, id: "x", type: "identity.approval", at: 1, provider: "nostr", request: "r", url: "https://bunker.test/auth" }, "r", true))
      .toBe("ghostly: Approve the request at this link:\nhttps://bunker.test/auth\n");
  });

  // A daemon started before the `request` id (upgraded CLI, `daemon restart` not run yet) tags no event: `identity add`
  // printed none of its waits, so the bunker's approval link never showed and the proof waited out its --timeout.
  it("a wait from a daemon that tags no request is still told", () => {
    const untagged: GhostlyEvent = { seq: 1, id: "x", type: "identity.approval", at: 1, provider: "nostr", url: "https://bunker.test/auth" };
    expect(identityWaitLines(untagged, "r", true)).toBe("ghostly: Approve the request at this link:\nhttps://bunker.test/auth\n");
    expect(identityWaitLines({ ...untagged, type: "identity.progress", url: undefined, message: "Approve it." }, "r", false)).toContain("\"message\":\"Approve it.\"");
    expect(identityWaitLines({ ...untagged, request: "other" }, "r", true)).toBe("");
  });

  // Nobody approved a Pubky sign-in: it ended as `engine`, "The operation was aborted due to timeout", after 300 s,
  // naming neither the approval it waited for nor --timeout. A local double, not the public relay.
  it("an approval that does not come in time is a timeout naming it and --timeout", async () => {
    const { ctx, node } = fake();
    const signer = IDENTITY_PROVIDERS.find((p) => p.id === "pubky")!.signers.find((s) => s.kind === "in-app") as InAppSigner<unknown>;
    const run = vi.spyOn(signer, "run").mockImplementation((sctx) => new Promise((_, reject) => {
      sctx.signal!.addEventListener("abort", () => reject(sctx.signal!.reason));
    }));
    try {
      await expect(callApi(ctx, "identity.add", { provider: "pubky", timeout: 5 })).rejects.toMatchObject({
        code: "timeout", message: "Timed out after 5 s waiting for Pubky Ring or Pubky Passport to approve the Pubky proof: --timeout <seconds> waits longer",
      });
    } finally { run.mockRestore(); }
    expect(node.beginIdentityProof).not.toHaveBeenCalled();
  }, 15_000);

  // The remote signer gave up after its own 2 minutes whatever --timeout said (600 s waited 120), as `engine`,
  // "Signer timed out". Loopback bunker that never answers sign_event; only setTimeout is faked, the CLI's signal is real.
  it("a remote signer waits as long as --timeout, and its end is a timeout naming the approval", async () => {
    const { ctx, node } = fake();
    node.beginIdentityProof.mockImplementation(async ({ provider, subject }: { provider: string; subject: string }) => ({
      draftId: "nip46", binding: { v: 1, provider, subject, key: "y".repeat(52), issuedAt: 1_800_000_000, expiresAt: 1_800_086_400, nonce: "A".repeat(22) },
    }));
    const fixture = await startTestBunker(0, { hold: () => new Promise(() => {}) });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      let settled = false;
      const added = callApi(ctx, "identity.add", { provider: "nostr", signer: "nip46", fields: { bunker: fixture.bunker }, timeout: 600 }).finally(() => { settled = true; });
      const outcome = added.catch((error: unknown) => error);
      while (!fixture.methods.includes("sign_event")) await new Promise((r) => setImmediate(r));
      await vi.advanceTimersByTimeAsync(121_000);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(480_000);
      expect(await outcome).toMatchObject({
        code: "timeout", message: "Timed out after 600 s waiting for Remote signer (NIP-46) to approve the Nostr proof: --timeout <seconds> waits longer",
      });
      expect(node.cancelIdentityProof).toHaveBeenCalledWith({ draftId: "nip46" });
    } finally { vi.useRealTimers(); await fixture.close(); }
  });

  // The signer approved at once, the engine's check ran past --timeout and then refused the proof: the answer was
  // `timeout`, "waiting to approve, --timeout waits longer", hiding why it was refused. The CLI's deadline is a signal
  // fired here by hand, so the test needs no wait; the loopback bunker answers every request.
  describe("a check that ends after --timeout", () => {
    const binding = (provider: string, subject: string) => ({ draftId: "late", binding: { v: 1, provider, subject, key: "y".repeat(52), issuedAt: 1_800_000_000, expiresAt: 1_800_086_400, nonce: "A".repeat(22) } });
    /** `identity add` whose deadline (`--timeout 7`) fires as the engine's check starts; `check` then ends it. */
    async function lateCheck(params: Record<string, unknown>, check: () => Promise<unknown>) {
      const { ctx, node } = fake();
      node.beginIdentityProof.mockImplementation(async ({ provider, subject }: { provider: string; subject: string }) => binding(provider, subject));
      const deadline = new AbortController();
      const timeout = AbortSignal.timeout.bind(AbortSignal);
      const spy = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => (ms === 7_000 ? deadline.signal : timeout(ms)));
      node.completeIdentityProof.mockImplementation(async () => {
        deadline.abort(new DOMException("The operation was aborted due to timeout", "TimeoutError"));
        return check();
      });
      try {
        const outcome = await callApi(ctx, "identity.add", { ...params, timeout: 7 }).then(() => undefined, (error: unknown) => error);
        return { outcome, node, deadline };
      } finally { spy.mockRestore(); }
    }

    it("a Nostr or NIP-05 remote signer's proof refused after it keeps the refusal's words and code", async () => {
      const cases = [
        ["nostr", "nip46", {}, "The event is not signed by that key"],
        ["domain", "nip05-nip46", { domain: "example.com" }, "example.com does not list this key under _ in /.well-known/nostr.json"],
      ] as const;
      for (const [provider, signer, fields, why] of cases) {
        const fixture = await startTestBunker(0);
        try {
          const { outcome, node, deadline } = await lateCheck({ provider, signer, fields: { ...fields, bunker: fixture.bunker } }, async () => { throw new Error(why); });
          expect(deadline.signal.aborted).toBe(true);
          expect(fixture.methods).toContain("sign_event");
          expect(asCliError(outcome).toJSON()).toEqual({ code: "engine", message: why });
          expect(node.cancelIdentityProof).toHaveBeenCalledWith({ draftId: "late" });
        } finally { await fixture.close(); }
      }
    });

    it("a check that could not run after it is that, not a timeout", async () => {
      const fixture = await startTestBunker(0);
      try {
        const { outcome } = await lateCheck({ provider: "domain", signer: "nip05-nip46", fields: { domain: "example.com", bunker: fixture.bunker } }, async () => {
          throw new IdentityCheckUnavailable("example.com could not be reached");
        });
        expect(outcome).toBeInstanceOf(IdentityCheckUnavailable);
        // Try again later, as any check that could not run: not a Ghostly failure.
        expect(asCliError(outcome).toJSON()).toEqual({ code: "unavailable", message: "example.com could not be reached" });
      } finally { await fixture.close(); }
    });

    it("a Pubky proof refused after it keeps the refusal's words", async () => {
      const signer = IDENTITY_PROVIDERS.find((p) => p.id === "pubky")!.signers.find((s) => s.kind === "in-app") as InAppSigner<unknown>;
      // Approved before the deadline: the work runs with the session, its file written, then the check refuses.
      const run = vi.spyOn(signer, "run").mockImplementation((_, work) => work({ subject: async () => "o".repeat(52), sign: async () => ({ folder: "f" }) }));
      try {
        const { outcome } = await lateCheck({ provider: "pubky" }, async () => { throw new Error("The proof file is not on the homeserver"); });
        expect(asCliError(outcome).toJSON()).toEqual({ code: "engine", message: "The proof file is not on the homeserver" });
      } finally { run.mockRestore(); }
    });

    it("a signer that has not answered when it fires is still a timeout", async () => {
      const { ctx, node } = fake();
      node.beginIdentityProof.mockImplementation(async ({ provider, subject }: { provider: string; subject: string }) => binding(provider, subject));
      const fixture = await startTestBunker(0, { hold: () => new Promise(() => {}) });
      const deadline = new AbortController();
      const timeout = AbortSignal.timeout.bind(AbortSignal);
      const spy = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => (ms === 7_000 ? deadline.signal : timeout(ms)));
      try {
        const outcome = callApi(ctx, "identity.add", { provider: "nostr", signer: "nip46", fields: { bunker: fixture.bunker }, timeout: 7 }).catch((error: unknown) => error);
        while (!fixture.methods.includes("sign_event")) await new Promise((r) => setImmediate(r));
        deadline.abort(new DOMException("The operation was aborted due to timeout", "TimeoutError"));
        expect(await outcome).toMatchObject({
          code: "timeout", message: "Timed out after 7 s waiting for Remote signer (NIP-46) to approve the Nostr proof: --timeout <seconds> waits longer",
        });
        expect(node.completeIdentityProof).not.toHaveBeenCalled();
      } finally { spy.mockRestore(); await fixture.close(); }
    });
  });

  // Pubky's relay keeps a request five minutes: --timeout 600 waited 300 s and ended as `engine`; then `bad_request`
  // (exit 1) in the API's words, where a --timeout under 5 is a usage error naming the flag.
  it("refuses a --timeout longer than the Pubky relay keeps the request, before the signer runs, as a usage error", async () => {
    const { ctx } = fake();
    const signer = IDENTITY_PROVIDERS.find((p) => p.id === "pubky")!.signers.find((s) => s.kind === "in-app") as InAppSigner<unknown>;
    const run = vi.spyOn(signer, "run");
    try {
      for (const timeout of [600, 900, 3]) {
        await expect(callApi(ctx, "identity.add", { provider: "pubky", timeout })).rejects.toMatchObject({
          code: "usage", message: `--timeout takes a number of seconds from 5 to 300 for Pubky Ring or Pubky Passport (it waits at most 300 s for an approval), not ${timeout}`,
        });
      }
      expect(run).not.toHaveBeenCalled();
      // At 300 its own five minutes may end before the CLI's: still a timeout, not "Nobody approved the request in time".
      run.mockImplementation(async (sctx) => { expect(sctx.waitMs).toBe(300_000); throw new SignerTimeout("Nobody approved the request in time. Start again for a new one."); });
      await expect(callApi(ctx, "identity.add", { provider: "pubky" })).rejects.toMatchObject({
        code: "timeout", message: "Timed out after 300 s waiting for Pubky Ring or Pubky Passport to approve the Pubky proof: --timeout <seconds> waits longer",
      });
      expect(run).toHaveBeenCalledTimes(1);
    } finally { run.mockRestore(); }
  });

  // `identity complete <draft>` with nothing said "evidence is required", the API's word, naming neither way to give it.
  it("asks for a tool's missing output by where the CLI takes it, and a published record for none", async () => {
    const { ctx, node } = fake();
    let n = 0;
    node.beginIdentityProof.mockImplementation(async ({ provider, subject }: { provider: string; subject: string }) => ({
      draftId: `d${++n}`, binding: { v: 1, provider, subject, key: "y".repeat(52), issuedAt: 1_800_000_000, expiresAt: 1_800_086_400, nonce: "A".repeat(22) },
    }));
    node.completeIdentityProof.mockResolvedValue({ id: "p1", provider: "domain", subject: "example.com", verified: true, issuedAt: 1, expiresAt: 2, sharedWith: [] });
    const ssh = await callApi(ctx, "identity.add", { provider: "ssh", subject: `SHA256:${"A".repeat(43)}`, signer: "ssh-keygen" }) as { draft: string };
    for (const evidence of [undefined, "", " \n"]) {
      await expect(callApi(ctx, "identity.complete", { draft: ssh.draft, evidence })).rejects.toMatchObject({
        code: "usage", details: { needs: "evidence" },
        message: `Missing the output of the signing step (ssh-keygen): give it from a file (--evidence-file f) or on stdin (… | ghostly identity complete ${ssh.draft})`,
      });
    }
    // The label put in a sentence where it does not read: "Missing what Sign with a key of the DID printed".
    const did = await callApi(ctx, "identity.add", { provider: "did", subject: "did:key:z6MkhaXgBZDvotDkL5257faiztiGiC2QtKLGpbnnEGta2doK", signer: "sign" }) as { draft: string };
    await expect(callApi(ctx, "identity.complete", { draft: did.draft })).rejects.toMatchObject({
      code: "usage", message: `Missing the output of the signing step (Sign with a key of the DID): give it from a file (--evidence-file f) or on stdin (… | ghostly identity complete ${did.draft})`,
    });
    expect(node.completeIdentityProof).not.toHaveBeenCalled();
    const domain = await callApi(ctx, "identity.add", { provider: "domain", subject: "example.com", signer: "dns" }) as { draft: string };
    await expect(callApi(ctx, "identity.complete", { draft: domain.draft })).resolves.toMatchObject({ done: true });
    expect(node.completeIdentityProof).toHaveBeenCalledWith({ draftId: domain.draft, evidence: { method: "dns" } });
  });

  /**
   * `identity add` printed the app's steps as they are: "Then press Check" (a domain, a did:web), "paste it into Ghostly"
   * (a Bitcoin wallet), "Paste the whole signature it prints" (ssh-keygen). The CLI has neither the button nor the
   * field, and its answer never named `identity complete`, the step that finishes the proof here.
   */
  describe("identity add names the CLI's next step, not the app's", () => {
    type Added = { draft: string; instructions: { steps: { text: string; copy?: string }[]; paste?: string } };
    const APP_ONLY = /press Check|into Ghostly|\bpaste\b(?! the (statement|address))/i;
    function adding() {
      const { ctx, node } = fake();
      let n = 0;
      node.beginIdentityProof.mockImplementation(async ({ provider, subject }: { provider: string; subject: string }) => ({
        draftId: `d${++n}`, binding: { v: 1, provider, subject, key: "y".repeat(52), issuedAt: 1_800_000_000, expiresAt: 1_800_086_400, nonce: "A".repeat(22) },
      }));
      return (provider: string, subject: string, signer?: string) => callApi(ctx, "identity.add", { provider, subject, signer }) as Promise<Added>;
    }

    it("ssh-keygen: keep what it prints, then identity complete with this draft from a file or a pipe", async () => {
      const added = await adding()("ssh", `SHA256:${"A".repeat(43)}`);
      const texts = added.instructions.steps.map((s) => s.text);
      expect(texts.filter((t) => APP_ONLY.test(t))).toEqual([]);
      expect(texts).toContain("Keep the whole signature it prints, from -----BEGIN SSH SIGNATURE----- to -----END SSH SIGNATURE-----. Your private key never leaves your computer.");
      expect(added.instructions.steps.at(-1)).toEqual({
        text: `Then finish it with what you kept (SSH signature), from a file or piped to it (… | ghostly identity complete ${added.draft}). It answers the proof; show it to a contact with ghostly identity share <chat> <id>.`,
        copy: `ghostly identity complete ${added.draft} --evidence-file <file>`,
      });
    });

    it("gpg: the app's steps as they are, then identity complete with this draft", async () => {
      const added = await adding()("openpgp", "A".repeat(40), "gpg");
      expect(added.instructions.steps.slice(0, -1).map((s) => s.text)).toEqual([
        "Save the statement to a file (it is one line, with no newline at the end):",
        "Sign it and export your public key, then copy everything this prints:",
        "On a YubiKey or another OpenPGP card, gpg asks for the card's PIN, and for a touch if the card requires one. Without a shell, save the statement below in a text file and sign that file.",
      ]);
      expect(added.instructions.steps.at(-1)).toMatchObject({ text: expect.stringContaining(`(Signed statement and public key), from a file or piped to it (… | ghostly identity complete ${added.draft})`), copy: `ghostly identity complete ${added.draft} --evidence-file <file>` });
    });

    it("a published record (a domain's TXT, a GitHub account's key): no Check button, identity complete looks it up", async () => {
      const add = adding();
      const dns = await add("domain", "example.com", "dns");
      expect(dns.instructions.steps.map((s) => s.text)).toContain("Set the TTL to 300 seconds or less, so removing the record takes effect quickly. Then finish it with the last step: DNS changes can take a few minutes to appear.");
      expect(dns.instructions.steps.at(-1)).toEqual({
        text: "Once it is published, check it from here: the engine looks it up. It answers the proof; show it to a contact with ghostly identity share <chat> <id>.",
        copy: `ghostly identity complete ${dns.draft}`,
      });
      const github = await add("ssh-github", "octocat");
      expect(github.instructions.steps.filter((s) => APP_ONLY.test(s.text))).toEqual([]);
      expect(github.instructions.steps.at(-1)?.copy).toBe(`ghostly identity complete ${github.draft} --evidence-file <file>`);
    });

    it("no signer that runs here says press Check or paste into Ghostly", async () => {
      const add = adding();
      const SUBJECTS: Record<string, string[]> = {
        ssh: [`SHA256:${"A".repeat(43)}`], "ssh-github": ["octocat"], "ssh-gitlab": ["someone"], openpgp: ["A".repeat(40)], domain: ["example.com"],
        did: ["did:web:example.com", "did:key:z6MkhaXgBZDvotDkL5257faiztiGiC2QtKLGpbnnEGta2doK"],
        // A legacy 1… address too: Bitcoin Core, Electrum and Trezor Suite sign only those.
        bitcoin: ["bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq", "1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa"],
      };
      const seen: string[] = [];
      for (const p of IDENTITY_PROVIDERS) for (const s of p.signers) {
        if (s.kind !== "external-tool" && s.kind !== "publish") continue;
        for (const subject of SUBJECTS[p.id] ?? []) {
          // did:key has no published form ("Publishing works for did:web only").
          const added = await add(p.id, subject, s.id).catch(() => undefined);
          if (!added) continue;
          seen.push(`${p.id}/${s.id}`);
          const wrong = added.instructions.steps.filter((step) => APP_ONLY.test(step.text)).map((step) => step.text);
          expect(wrong, `${p.id}/${s.id}`).toEqual([]);
          expect(added.instructions.steps.at(-1)?.copy, `${p.id}/${s.id}`).toMatch(new RegExp(`^ghostly identity complete ${added.draft}( --evidence-file <file>)?$`));
        }
      }
      expect(new Set(seen)).toEqual(new Set(["ssh/ssh-keygen", "ssh-github/ssh-keygen", "ssh-gitlab/ssh-keygen", "openpgp/gpg", "openpgp/gpg-keys-openpgp-org", "domain/dns", "domain/https",
        "did/sign", "did/file", "did/service", "bitcoin/sparrow", "bitcoin/bitcoin-core", "bitcoin/electrum", "bitcoin/coldcard", "bitcoin/trezor", "bitcoin/other"]));
    });

    /**
     * A wallet that cannot sign for the address (Bitcoin Core, Electrum or Trezor Suite and a bc1q… one) answered a draft, exit 0,
     * whose last step said to finish it with "what you kept": there was nothing to sign, and the draft held one of the
     * daemon's four places. The app shows the wallet's reason beside its picker; the CLI has none, so it refuses, with the
     * signers that can.
     */
    it("a wallet that cannot sign for the address is refused before any draft, naming the signers that can", async () => {
      const { ctx, node } = fake();
      node.beginIdentityProof.mockImplementation(async ({ provider, subject }: { provider: string; subject: string }) => ({
        draftId: "cannot", binding: { v: 1, provider, subject, key: "y".repeat(52), issuedAt: 1_800_000_000, expiresAt: 1_800_086_400, nonce: "A".repeat(22) },
      }));
      for (const [signer, name] of [["bitcoin-core", "Bitcoin Core"], ["electrum", "Electrum"], ["trezor", "Trezor Suite"]]) {
        node.cancelIdentityProof.mockClear();
        await expect(callApi(ctx, "identity.add", { provider: "bitcoin", subject: "bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq", signer })).rejects.toMatchObject({
          code: "unavailable",
          message: `${name} cannot sign for a native SegWit (bc1q…) address in a format Ghostly accepts. Try Sparrow Wallet or COLDCARD, or another wallet that signs BIP-322 (here: --signer sparrow or coldcard or other)`,
        });
        expect(node.cancelIdentityProof, signer).toHaveBeenCalledWith({ draftId: "cannot" });
      }
      // The same wallet with an address it signs for goes on as before.
      await expect(callApi(ctx, "identity.add", { provider: "bitcoin", subject: "1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa", signer: "bitcoin-core" })).resolves.toMatchObject({ done: false, signer: "bitcoin-core" });
      // Its copy stays a copy: the CLI's words ran from "copy" to "into Ghostly" across the "and".
      const electrum = await callApi(ctx, "identity.add", { provider: "bitcoin", subject: "1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa", signer: "electrum" }) as { instructions: { steps: { text: string }[] } };
      expect(electrum.instructions.steps.map((s) => s.text)).toContain("Paste the statement into Message, click Sign, copy the Signature and keep it for the last step.");
    });

    /** The refused add began a draft first, and the engine dropped its oldest one then: the CLI forgets that one too. */
    it("a refused add still lets go of the draft the engine dropped as it began", async () => {
      const { ctx, node } = fake();
      let n = 0;
      node.beginIdentityProof.mockImplementation(async ({ provider, subject }: { provider: string; subject: string }) => ({
        draftId: `room${++n}`, binding: { v: 1, provider, subject, key: "y".repeat(52), issuedAt: 1_800_000_000, expiresAt: 1_800_086_400, nonce: "A".repeat(22) },
      }));
      const added = [];
      for (let i = 0; i < 4; i++) added.push(await callApi(ctx, "identity.add", { provider: "domain", subject: "example.com", signer: "dns" }) as { draft: string });
      await expect(callApi(ctx, "identity.add", { provider: "bitcoin", subject: "bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq", signer: "bitcoin-core" })).rejects.toMatchObject({ code: "unavailable" });
      await expect(callApi(ctx, "identity.cancel", { draft: added[0].draft })).rejects.toMatchObject({ code: "not_found" });
      await expect(callApi(ctx, "identity.cancel", { draft: added[1].draft })).resolves.toMatchObject({ cancelled: added[1].draft });
    });
  });

  /**
   * The engine keeps a draft 30 minutes and four at once. `identity add` promised an hour (`expiresInSeconds: 3600`) and
   * kept every draft, so a draft the engine had dropped went on to it and failed as "This proof was started too long ago".
   */
  it("keeps a draft as long as the engine does, and says so", async () => {
    const { ctx, node } = fake();
    let n = 0;
    node.beginIdentityProof.mockImplementation(async ({ provider, subject }: { provider: string; subject: string }) => ({
      draftId: `keep${++n}`, binding: { v: 1, provider, subject, key: "y".repeat(52), issuedAt: 1_800_000_000, expiresAt: 1_800_086_400, nonce: "A".repeat(22) },
    }));
    node.completeIdentityProof.mockResolvedValue({ id: "p1", provider: "domain", subject: "example.com", verified: true, issuedAt: 1, expiresAt: 2, sharedWith: [] });
    const gone = { code: "not_found", message: "No such draft here: it is kept by the daemon that made it, for 30 minutes and while fewer than 4 newer ones wait" };
    const add = () => callApi(ctx, "identity.add", { provider: "domain", subject: "example.com", signer: "dns" }) as Promise<{ draft: string; expiresInSeconds: number }>;

    const added = [];
    for (let i = 0; i < 5; i++) added.push(await add());
    expect(added[0].expiresInSeconds).toBe(30 * 60);
    await expect(callApi(ctx, "identity.complete", { draft: added[0].draft })).rejects.toMatchObject(gone);
    await expect(callApi(ctx, "identity.complete", { draft: added[1].draft })).resolves.toMatchObject({ done: true });
    expect(node.completeIdentityProof).toHaveBeenCalledTimes(1);

    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const old = await add();
      vi.setSystemTime(Date.now() + 31 * 60_000);
      await expect(callApi(ctx, "identity.complete", { draft: old.draft })).rejects.toMatchObject(gone);
      await expect(callApi(ctx, "identity.cancel", { draft: old.draft })).rejects.toMatchObject(gone);
    } finally { vi.useRealTimers(); }
    expect(node.completeIdentityProof).toHaveBeenCalledTimes(1);
  });

  // A second `identity complete` of a draft just finished here (a script retrying after a lost answer) was told the
  // draft expired or is another daemon's, not that it became the proof `identity list` shows.
  it("a draft finished here says so, naming its proof", async () => {
    const { ctx, node } = fake();
    node.beginIdentityProof.mockResolvedValue({ draftId: "done1", binding: { v: 1, provider: "domain", subject: "example.com", key: "y".repeat(52), issuedAt: 1_800_000_000, expiresAt: 1_800_086_400, nonce: "A".repeat(22) } });
    node.completeIdentityProof.mockResolvedValue({ id: "p1", provider: "domain", subject: "example.com", verified: true, issuedAt: 1, expiresAt: 2, sharedWith: [] });
    const added = await callApi(ctx, "identity.add", { provider: "domain", subject: "example.com", signer: "dns" }) as { draft: string };
    await expect(callApi(ctx, "identity.complete", { draft: added.draft })).resolves.toMatchObject({ done: true, proof: { id: "p1" } });
    const finished = { code: "not_found", message: "This draft is already finished: its proof is p1 (ghostly identity list)" };
    await expect(callApi(ctx, "identity.complete", { draft: added.draft })).rejects.toMatchObject(finished);
    await expect(callApi(ctx, "identity.cancel", { draft: added.draft })).rejects.toMatchObject(finished);
    expect(node.completeIdentityProof).toHaveBeenCalledTimes(1);
    expect(node.cancelIdentityProof).not.toHaveBeenCalled();
  });
});
