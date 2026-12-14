// covers: proofs.did, proofs.binding
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ed25519 } from "@noble/curves/ed25519.js";
import { p256 } from "@noble/curves/nist.js";
import { didGhostlyServiceEntry, identityStatement, newIdentityBinding, toBase64Url, utf8Encode, type IdentityStatement } from "@ghostly/core";
import { IdentityOps } from "../src/engine/identityOps";
import { STORES, transact } from "../src/shared/idb";
import type { IdentityFetch, IdentityProofProvider } from "../src/proofs/contract";
import { did as engineDid } from "../src/proofs/providers/did";
import { clearDidCache } from "../src/proofs/did";
import { answerDoh, queryFromUrl, type Zone } from "./helpers/dohZone";
import { setUiNetworkSource } from "../src/proofs/uiFetch";

// The add dialog's lookups run only while Ghostly's network is on, which the UI says.
setUiNetworkSource(() => true);

// The proof-key seed is sealed with a 600k-iteration PBKDF2 key: a cheap reversible seal keeps the test fast.
vi.mock("../src/engine/paymentAdapters/persistence", async importOriginal => {
  const real = await importOriginal<typeof import("../src/engine/paymentAdapters/persistence")>();
  const mix = (bytes: Uint8Array, password: string) => bytes.map((b, i) => b ^ password.charCodeAt(i % password.length));
  return {
    ...real,
    sealSeed: async (seed: string, password: string) => ({ version: 1, salt: [], iv: [], ciphertext: [...mix(new TextEncoder().encode(seed), password)] }),
    unsealSeed: async (sealed: { ciphertext: number[] }, password: string) => new TextDecoder().decode(mix(new Uint8Array(sealed.ciphertext), password)),
  };
});

/**
 * The person's own Check of a DID proof, as the add dialog and the CLI take it: the signer's evidence, then the engine's
 * `completeIdentityProof`. Each resolves a DID with a 30 s cache of its own realm. On web and Desktop the dialog and the
 * engine share one; in the browser extension the engine runs in the offscreen document, a realm (and a cache) apart.
 * The Check must read the DID document as it is now there, where it is checked; a contact's checks keep sharing one read.
 */

const HOST = "id.example.com";
const WEB = `did:web:${HOST}`;
const b64u = (b: Uint8Array) => toBase64Url(b);
const json64 = (v: unknown) => b64u(utf8Encode(JSON.stringify(v)));

function keyOn(curve: "Ed25519" | "P-256") {
  const secret = curve === "Ed25519" ? ed25519.utils.randomSecretKey() : p256.utils.randomSecretKey();
  const jwk = curve === "Ed25519"
    ? { kty: "OKP", crv: "Ed25519", x: b64u(ed25519.getPublicKey(secret)) }
    : (full => ({ kty: "EC", crv: "P-256", x: b64u(full.slice(1, 33)), y: b64u(full.slice(33)) }))(p256.getPublicKey(secret, false));
  const jws = (statement: string) => {
    const h = json64({ alg: curve === "Ed25519" ? "EdDSA" : "ES256" });
    const payload = b64u(utf8Encode(statement));
    const input = utf8Encode(`${h}.${payload}`);
    return `${h}.${payload}.${b64u(curve === "Ed25519" ? ed25519.sign(input, secret) : p256.sign(input, secret))}`;
  };
  return { jwk, jws };
}

const document = (keys: { fragment: string; jwk: object }[], service: object[] = []) => JSON.stringify({
  "@context": ["https://www.w3.org/ns/did/v1"], id: WEB,
  verificationMethod: keys.map(k => ({ id: `${WEB}#${k.fragment}`, type: "JsonWebKey2020", controller: WEB, publicKeyJwk: k.jwk })),
  authentication: keys.map(k => `#${k.fragment}`), assertionMethod: keys.map(k => `${WEB}#${k.fragment}`), service,
});

/** The person's web server and a DoH resolver; each realm reaches it through its own fetch, its did.json reads counted. */
function webServer() {
  const zone: Zone = { a: { [HOST]: ["203.0.113.7"] }, txt: {}, ttl: 0 };
  const state = { didJson: "", reads: { page: 0, engine: 0 } };
  const serve: IdentityFetch = async url => {
    if (url.startsWith("https://dns.quad9.net/dns-query?")) return { status: 200, contentType: "application/dns-message", text: "", bytes: answerDoh(queryFromUrl(url), zone) };
    if (new URL(url).hostname !== HOST) throw new TypeError("Failed to fetch");
    if (!url.endsWith("/.well-known/did.json")) return { status: 404, contentType: "text/plain", text: "", bytes: new Uint8Array() };
    return { status: 200, contentType: "application/json", text: state.didJson, bytes: utf8Encode(state.didJson) };
  };
  const fetcherFor = (realm: "page" | "engine"): typeof fetch => async input => {
    const url = String(input);
    if (url.endsWith("/did.json")) state.reads[realm]++;
    const r = await serve(url);
    return new Response(r.bytes.length ? (r.bytes as Uint8Array<ArrayBuffer>) : null, { status: r.status, headers: { "content-type": r.contentType } });
  };
  return { state, fetcherFor };
}

/** The engine, with its identities over `did` (the engine realm's provider), reaching the server by `identityFetch`. */
async function engine(identityFetch: typeof fetch) {
  await transact([STORES.settings], stores => stores[STORES.settings].clear());
  const node = {
    links: new Map(), settings: {}, networkOn: true, options: { identityFetch },
    chatChanged: () => {}, metaChanged: () => {}, cueFeedback: () => {},
    stateSnapshot: { allChatsChanged: () => {} },
    storage: { updateIdentities: async () => { throw new Error("no chats here"); } },
    transport: { publish: async () => {}, resolve: async () => null, publishPayload: async () => {} },
  };
  const ops = new IdentityOps(node as never);
  (ops.identities as unknown as { providers: () => IdentityProofProvider[] }).providers = () => [engineDid as IdentityProofProvider];
  await ops.identities.load();
  return ops;
}

/** The add dialog's realm: the same module in another instance (the extension's tab), or the engine's own (web, Desktop). */
async function dialogRealm(apart: boolean) {
  if (!apart) return { did: engineDid };
  vi.resetModules();
  const page = await import("../src/proofs/providers/did");
  (await import("../src/proofs/uiFetch")).setUiNetworkSource(() => true);
  expect(page.did).not.toBe(engineDid);
  return { did: page.did };
}

const signerOf = <K extends "sign" | "service">(provider: typeof engineDid, id: K) => provider.signers.find(s => s.id === id)!;

let server: ReturnType<typeof webServer>;
beforeEach(() => {
  clearDidCache();
  server = webServer();
  // The dialog's checks (preview, the sign method's parse) run on the UI's fetch: the global one.
  vi.spyOn(globalThis, "fetch").mockImplementation(server.fetcherFor("page"));
});
afterEach(() => { vi.restoreAllMocks(); });

for (const [realms, apart] of [["the extension: the dialog and the engine in two realms", true], ["web and Desktop: one realm", false]] as const) {
  describe(`completeIdentityProof right after editing the DID document (${realms})`, () => {
    it("service: refused before the entry is in did.json, accepted when Check is pressed again at once after it is added", async () => {
      const k = keyOn("Ed25519");
      const services: object[] = [];
      server.state.didJson = document([{ fragment: "k", jwk: k.jwk }], services);
      const ops = await engine(server.fetcherFor("engine"));
      const dialog = await dialogRealm(apart);
      const { draftId, binding } = ops.beginIdentityProof({ provider: "did", subject: WEB });
      const s = identityStatement(binding);
      await dialog.did.subject.preview!(WEB, { signal: new AbortController().signal });
      const service = signerOf(dialog.did, "service");
      if (service.kind !== "publish") throw new Error("the service signer publishes");
      const check = async () => ops.completeIdentityProof({ draftId, evidence: await service.evidence(s) });

      await expect(check()).rejects.toThrow(/no Ghostly service for this proof/);
      services.push(didGhostlyServiceEntry(WEB, s.binding.key, s.id));
      server.state.didJson = document([{ fragment: "k", jwk: k.jwk }], services);
      await expect(check()).resolves.toMatchObject({ provider: "did", subject: WEB });
      // Each of the engine's two Checks read did.json; the dialog read it once, for the preview.
      expect(server.state.reads).toEqual({ page: 1, engine: 2 });
    });

    it("sign: a key just added to did.json, after an earlier Check read it without that key, is accepted", async () => {
      const first = keyOn("Ed25519"), added = keyOn("P-256");
      server.state.didJson = document([{ fragment: "key-1", jwk: first.jwk }]);
      const ops = await engine(server.fetcherFor("engine"));
      const dialog = await dialogRealm(apart);
      const { draftId, binding } = ops.beginIdentityProof({ provider: "did", subject: WEB });
      const s = identityStatement(binding);
      await dialog.did.subject.preview!(WEB, { signal: new AbortController().signal });
      // An earlier Check, with the service method, read did.json in the engine and was refused.
      const service = signerOf(dialog.did, "service");
      if (service.kind !== "publish") throw new Error("the service signer publishes");
      await expect(ops.completeIdentityProof({ draftId, evidence: await service.evidence(s) })).rejects.toThrow(/no Ghostly service/);

      server.state.didJson = document([{ fragment: "key-1", jwk: first.jwk }, { fragment: "key-2", jwk: added.jwk }]);
      const sign = signerOf(dialog.did, "sign");
      if (sign.kind !== "external-tool") throw new Error("the sign signer pastes back");
      const evidence = await sign.parse(added.jws(s.text), s);
      expect(evidence).toMatchObject({ method: "jws", vm: `${WEB}#key-2` });
      await expect(ops.completeIdentityProof({ draftId, evidence })).resolves.toMatchObject({ provider: "did", subject: WEB });
    });
  });
}

describe("a contact's checks in the engine", () => {
  it("of one did:web within 30 s, after the person's own Check, share one read of did.json, a refused one too", async () => {
    const k = keyOn("Ed25519");
    const listed = identityStatement(newIdentityBinding({ provider: "did", subject: WEB, validitySeconds: 90 * 86_400 }).binding);
    const removed = identityStatement(newIdentityBinding({ provider: "did", subject: WEB, validitySeconds: 90 * 86_400 }).binding);
    server.state.didJson = document([{ fragment: "k", jwk: k.jwk }], [didGhostlyServiceEntry(WEB, listed.binding.key, listed.id)]);
    const ops = await engine(server.fetcherFor("engine"));
    const contactCheck = (s: IdentityStatement) => (ops.identities as unknown as { verifyContact(s: IdentityStatement, e: unknown): Promise<unknown> }).verifyContact(s, { method: "service" });
    await expect(contactCheck(listed)).resolves.toMatchObject({ subject: WEB });
    await expect(contactCheck(removed)).rejects.toThrow(/no Ghostly service for this proof/);
    await expect(contactCheck(listed)).resolves.toMatchObject({ subject: WEB });
    expect(server.state.reads.engine).toBe(1);
  });
});
