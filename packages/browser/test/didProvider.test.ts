import { spawnSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ed25519 } from "@noble/curves/ed25519.js";
import { p256 } from "@noble/curves/nist.js";
import { secp256k1 } from "@noble/curves/secp256k1.js";
import { base58 } from "@scure/base";
import {
  createIdentity, didDhtDocument, didGhostlyServiceEntry, IdentityCheckUnavailable, didWebFile, encodeDidDhtDeactivated, encodeDidDhtPacket, identityStatement, newIdentityBinding, sign, signDidDhtPacket,
  toBase64Url, utf8Encode, type DidDhtDocument, type IdentityStatement,
} from "@ghostly/core";
import type { IdentityFetch, IdentityFetchOptions, IdentityProofProvider, VerifyContext } from "../src/proofs/contract";
import { did, setOwnDidSource, type DidEvidence } from "../src/proofs/providers/did";
import { clearDidCache, resolveDid } from "../src/proofs/did";
import { clearDomainCache } from "../src/proofs/domain";
import { IDENTITY_PROVIDERS } from "../src/proofs/registry";
import { verifyIdentity } from "../src/proofs/verify";
import { describeIdentityProof } from "./helpers/identityProofContract";
import { answerDoh, queryFromUrl, type Zone } from "./helpers/dohZone";
import { setUiNetworkSource } from "../src/proofs/uiFetch";
// covers: proofs.did, proofs.contract

// The add dialog's lookups run only while Ghostly's network is on, which the UI says.
setUiNetworkSource(() => true);

const b64u = (b: Uint8Array) => toBase64Url(b);
const hex = (b: Uint8Array) => Array.from(b, x => x.toString(16).padStart(2, "0")).join("");
const json64 = (v: unknown) => b64u(utf8Encode(JSON.stringify(v)));
const signer = did.signers.find(s => s.id === "sign")!;
if (signer.kind !== "external-tool") throw new Error("the sign signer pastes back");
const serviceSigner = did.signers.find(s => s.id === "service")!;
if (serviceSigner.kind !== "publish") throw new Error("the service signer publishes");

/** A key on a curve, as its did:key, its JWK, and the signatures people paste. */
function keyOn(curve: "Ed25519" | "secp256k1" | "P-256") {
  const lib = curve === "Ed25519" ? ed25519 : curve === "secp256k1" ? secp256k1 : p256;
  const secret = lib.utils.randomSecretKey();
  const pub = curve === "Ed25519" ? ed25519.getPublicKey(secret) : (lib as typeof p256).getPublicKey(secret, true);
  const full = curve === "Ed25519" ? pub : (lib as typeof p256).getPublicKey(secret, false);
  const prefix = { Ed25519: [0xed, 0x01], secp256k1: [0xe7, 0x01], "P-256": [0x80, 0x24] }[curve];
  const alg = { Ed25519: "EdDSA", secp256k1: "ES256K", "P-256": "ES256" }[curve];
  const jwk = curve === "Ed25519" ? { kty: "OKP", crv: "Ed25519", x: b64u(pub) } : { kty: "EC", crv: curve, x: b64u(full.slice(1, 33)), y: b64u(full.slice(33)) };
  const raw = (m: Uint8Array) => (curve === "Ed25519" ? ed25519.sign(m, secret) : (lib as typeof p256).sign(m, secret));
  const jws = (statement: string, header: Record<string, unknown> = {}) => {
    const h = json64({ alg, ...header });
    const payload = b64u(utf8Encode(statement));
    return `${h}.${payload}.${b64u(raw(utf8Encode(`${h}.${payload}`)))}`;
  };
  return { curve, jwk, multibase: `z${base58.encode(Uint8Array.from([...prefix, ...pub]))}`, didKey: `did:key:z${base58.encode(Uint8Array.from([...prefix, ...pub]))}`, didJwk: `did:jwk:${json64(jwk)}`, raw, jws, alg };
}

const HOST = "id.example.com";
const WEB = `did:web:${HOST}`;

/** What a contact's app sees for a did:web: a DoH resolver and the domain's web server, with every fetch recorded. */
function webNetwork(host = HOST) {
  const zone: Zone = { a: { [host]: ["203.0.113.7"] }, txt: {}, ttl: 0 };
  const files = new Map<string, string | { status: number }>();
  const asked: { url: string; options?: IdentityFetchOptions }[] = [];
  const fetch: IdentityFetch = async (url, options) => {
    asked.push({ url, options });
    if (url.startsWith("https://dns.quad9.net/dns-query?")) return { status: 200, contentType: "application/dns-message", text: "", bytes: answerDoh(queryFromUrl(url), zone) };
    const u = new URL(url);
    if (u.hostname !== host) throw new TypeError("Failed to fetch");
    const body = files.get(u.pathname);
    if (body === undefined) return { status: 404, contentType: "text/plain", text: "", bytes: new Uint8Array() };
    if (typeof body !== "string") return { status: body.status, contentType: "text/plain", text: "", bytes: new Uint8Array() };
    const bytes = utf8Encode(body);
    if (bytes.length > (options?.maxBytes ?? 64 * 1024)) throw new Error("Identity check response too large");
    return { status: 200, contentType: "application/json", text: body, bytes };
  };
  return { zone, files, fetch, asked };
}

const document = (id: string, methods: { fragment: string; jwk: object; rel?: ("authentication" | "assertionMethod")[] }[], extra: object = {}) => ({
  "@context": ["https://www.w3.org/ns/did/v1"],
  id,
  verificationMethod: methods.map(m => ({ id: `${id}#${m.fragment}`, type: "JsonWebKey2020", controller: id, publicKeyJwk: m.jwk })),
  authentication: methods.filter(m => (m.rel ?? ["authentication"]).includes("authentication")).map(m => `#${m.fragment}`),
  assertionMethod: methods.filter(m => (m.rel ?? ["assertionMethod"]).includes("assertionMethod")).map(m => `${id}#${m.fragment}`),
  ...extra,
});

const ctxOf = (fetch: IdentityFetch): VerifyContext => ({ now: Math.floor(Date.now() / 1000), signal: new AbortController().signal, fetch });
const statementFor = (subject: string) => identityStatement(newIdentityBinding({ provider: "did", subject, validitySeconds: 90 * 86_400 }).binding);
const refuse: IdentityFetch = async url => { throw new Error(`Unexpected network access: ${url}`); };

beforeEach(() => { clearDidCache(); clearDomainCache(); });
afterEach(() => { vi.restoreAllMocks(); setOwnDidSource(() => undefined); });

// A did:key or did:jwk cannot change, so nothing can fail a re-check: the contract runs without `recheck` for them.
const fixed: IdentityProofProvider<DidEvidence> = { ...did, recheck: undefined };

describeIdentityProof("DID (did:key, Ed25519 JWS)", async () => {
  const k = keyOn("Ed25519"), other = keyOn("Ed25519");
  return {
    provider: fixed, subject: k.didKey,
    prove: async s => signer.parse(k.jws(s.text), s) as Promise<DidEvidence>,
    proveAsOther: async s => ({ method: "jws", vm: `${k.didKey}#${k.multibase}`, jws: other.jws(s.text) }),
  };
});

describeIdentityProof("DID (did:jwk, P-256 raw signature)", async () => {
  const k = keyOn("P-256"), other = keyOn("P-256");
  return {
    provider: fixed, subject: k.didJwk,
    prove: async s => signer.parse(hex(k.raw(utf8Encode(s.text))), s) as Promise<DidEvidence>,
    proveAsOther: async s => ({ method: "sig", vm: `${k.didJwk}#0`, sig: b64u(other.raw(utf8Encode(s.text))) }),
  };
});

describeIdentityProof("DID (did:web, secp256k1 JWS; a key removed stops counting)", async () => {
  const net = webNetwork(), k = keyOn("secp256k1"), other = keyOn("secp256k1");
  net.files.set("/.well-known/did.json", JSON.stringify(document(WEB, [{ fragment: "key-1", jwk: k.jwk }])));
  return {
    provider: did, subject: WEB, fetch: net.fetch,
    prove: async s => ({ method: "jws", vm: `${WEB}#key-1`, jws: k.jws(s.text, { kid: `${WEB}#key-1` }) }),
    proveAsOther: async s => ({ method: "jws", vm: `${WEB}#key-1`, jws: other.jws(s.text) }),
    revoke: () => { net.files.set("/.well-known/did.json", JSON.stringify(document(WEB, [{ fragment: "key-2", jwk: other.jwk }]))); clearDidCache(); },
  };
});

describeIdentityProof("DID (did:web, a file beside did.json)", async () => {
  const net = webNetwork(), k = keyOn("Ed25519");
  net.files.set("/user/alice/did.json", JSON.stringify(document(`${WEB}:user:alice`, [{ fragment: "k", jwk: k.jwk }])));
  const published: string[] = [];
  return {
    provider: did, subject: `${WEB}:user:alice`, fetch: net.fetch,
    prove: async s => { net.files.set(`/user/alice/ghostly/${s.id}.json`, didWebFile(s.binding.subject, s.text)); published.push(s.id); return { method: "file" }; },
    // Someone else's statement at this proof's address.
    proveAsOther: async s => { net.files.set(`/user/alice/ghostly/${s.id}.json`, didWebFile(s.binding.subject, s.text.replace("Nonce:", "Nonce: x"))); return { method: "file" }; },
    revoke: () => { for (const id of published) net.files.delete(`/user/alice/ghostly/${id}.json`); clearDidCache(); },
  };
});

describeIdentityProof("DID (did:web, a service in did.json)", async () => {
  const net = webNetwork(), k = keyOn("Ed25519");
  const services: object[] = [];
  const write = () => net.files.set("/.well-known/did.json", JSON.stringify(document(WEB, [{ fragment: "k", jwk: k.jwk }], { service: services })));
  write();
  return {
    provider: did, subject: WEB, fetch: net.fetch,
    prove: async s => { services.push(didGhostlyServiceEntry(WEB, s.binding.key, s.id)); write(); clearDidCache(); return { method: "service" }; },
    proveAsOther: async s => { services.length = 0; services.push(didGhostlyServiceEntry(WEB, createIdentity().pubKeyZ32, s.id)); write(); clearDidCache(); return { method: "service" }; },
    revoke: () => { services.length = 0; write(); clearDidCache(); },
  };
});

/** A did:dht published on a relay as the spec's Create step writes it: its identity key signs the packet. */
function dhtNetwork() {
  const identity = createIdentity();
  const document = didDhtDocument(identity.publicKey);
  const didDht = document.id;
  let payload: Uint8Array | undefined, seq = 1_700_000_000;
  const publish = (doc: DidDhtDocument) => { payload = signDidDhtPacket(identity, encodeDidDhtPacket(doc), seq++); };
  const fetch: IdentityFetch = async url => {
    if (url !== `https://pkarr.pubky.org/${identity.pubKeyZ32}` || !payload) return { status: 404, contentType: "", text: "", bytes: new Uint8Array() };
    return { status: 200, contentType: "application/pkarr.org/relays#payload", text: "", bytes: payload };
  };
  /** The same DID with a second key that alone may sign; the identity key keeps only capability invocation and delegation. */
  const rotated = (other: Uint8Array): DidDhtDocument => {
    const backup = { id: `${didDht}#backup`, type: "JsonWebKey" as const, controller: didDht, publicKeyJwk: { kty: "OKP" as const, crv: "Ed25519" as const, x: b64u(other), alg: "EdDSA", kid: "backup" } };
    const key = document.verificationMethod[0].id;
    return { ...document, verificationMethod: [...document.verificationMethod, backup], authentication: [backup.id], assertionMethod: [backup.id], capabilityInvocation: [key], capabilityDelegation: [key] };
  };
  return { identity, document, didDht, publish, rotated, fetch };
}

describeIdentityProof("DID (did:dht, the identity key's raw signature)", async () => {
  const net = dhtNetwork(), other = createIdentity();
  net.publish(net.document);
  return {
    provider: did, subject: net.didDht, fetch: net.fetch,
    prove: async s => ({ method: "sig", vm: `${net.didDht}#0`, sig: b64u(sign(utf8Encode(s.text), net.identity.seed)) }),
    proveAsOther: async s => ({ method: "sig", vm: `${net.didDht}#0`, sig: b64u(sign(utf8Encode(s.text), other.seed)) }),
    revoke: () => { net.publish(net.rotated(other.publicKey)); clearDidCache(); },
  };
});

describe("the DID provider", () => {
  it("is registered, advanced, and previews a subject before anything is signed", () => {
    expect(IDENTITY_PROVIDERS.map(p => p.id)).toContain("did");
    expect(did.advanced).toBe(true);
    expect(did.subject.preview).toBeTypeOf("function");
  });

  it("refuses this profile's own Ghostly did:dht, by name", () => {
    const mine = `did:dht:${createIdentity().pubKeyZ32}`;
    setOwnDidSource(() => mine);
    expect(() => did.subject.normalize(mine)).toThrow(/own Ghostly DID/);
    expect(did.subject.normalize(`did:dht:${createIdentity().pubKeyZ32}`)).toMatch(/^did:dht:/);
  });

  it("names unsupported methods, and writes DIDs short", () => {
    expect(() => did.subject.normalize("did:plc:ewvi7nxzyoun6zhxrhs64oiz")).toThrow(/did:plc is not supported yet/);
    const k = keyOn("Ed25519");
    expect(did.subject.short!(k.didKey)).toMatch(/^did:key:z6Mk.{8}…/);
    expect(did.subject.short!(`${WEB}:users:a-rather-long-name`)).toBe(`${WEB}:users:a-rather-long-name`);
    expect(did.subject.short!(WEB)).toBe(WEB);
  });

  it("writes two DIDs short alike only when they are the same: from the key, and a did:web's whole path", () => {
    for (const curve of ["Ed25519", "secp256k1", "P-256"] as const) {
      const a = keyOn(curve), b = keyOn(curve);
      // Every did:jwk starts `eyJjcnYi` ({"crv") and ends in the JSON's closing: the key's own `x` tells them apart.
      expect(did.subject.short!(a.didJwk)).toBe(`did:jwk x:${a.jwk.x.slice(0, 8)}…${a.jwk.x.slice(-4)}`);
      expect(did.subject.short!(a.didJwk)).not.toBe(did.subject.short!(b.didJwk));
      expect(did.subject.short!(a.didKey)).not.toBe(did.subject.short!(b.didKey));
    }
    const tenant = (name: string) => did.subject.short!(`did:web:identity.example.org:users:${name}`);
    expect(tenant("mallory")).not.toBe(tenant("ana"));
    expect(tenant("ana")).toBe("did:web:identity.example.org:users:ana");
    expect(did.subject.short!("did:web:github.com.login.zzastasia-smith-photography.com:ana")).toBe("did:web:…zzastasia-smith-photography.com:ana");
  });

  it("previews did:key offline: its method and key, and only signing applies", async () => {
    const k = keyOn("P-256");
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("no network for a did:key"));
    const preview = await did.subject.preview!(k.didKey, { signal: new AbortController().signal });
    expect(Object.fromEntries(preview.facts.map(f => [f.label, f.value]))).toMatchObject({ Method: "did:key, the key is the identifier", Key: expect.stringMatching(/\(P-256\)$/) });
    expect(preview.signers).toEqual(["sign"]);
  });

  it("previews did:web: domain, document and keys; publishing applies, and alone when no key can sign", async () => {
    const net = webNetwork(), k = keyOn("Ed25519");
    net.files.set("/.well-known/did.json", JSON.stringify(document(WEB, [{ fragment: "key-1", jwk: k.jwk }, { fragment: "agree", jwk: keyOn("P-256").jwk, rel: [] }])));
    const global = vi.spyOn(globalThis, "fetch").mockImplementation(async input => {
      const r = await net.fetch(String(input));
      return new Response(r.bytes.length ? r.bytes : null, { status: r.status, headers: { "content-type": r.contentType } });
    });
    const preview = await did.subject.preview!(WEB, { signal: new AbortController().signal });
    expect(Object.fromEntries(preview.facts.map(f => [f.label, f.value]))).toEqual({
      Method: "did:web", Domain: HOST, Document: `https://${HOST}/.well-known/did.json`, Key: "#key-1 (Ed25519)",
      "Not usable": "1 key: another curve, or not for authentication or assertionMethod",
    });
    expect(preview.signers).toEqual(["sign", "file", "service"]);
    expect(global).toHaveBeenCalled();
    clearDidCache();
    net.files.set("/.well-known/did.json", JSON.stringify({ id: WEB }));
    expect((await did.subject.preview!(WEB, { signal: new AbortController().signal })).signers).toEqual(["file", "service"]);
  });

  it("refuses a DID that cannot sign at all", async () => {
    const edEnc = `did:jwk:${json64({ ...keyOn("Ed25519").jwk, use: "enc" })}`;
    await expect(did.subject.preview!(edEnc, { signal: new AbortController().signal })).rejects.toThrow(/cannot sign/);
  });

  it("pastes back JWS and raw signatures in every shape, and records the key that signed", async () => {
    for (const curve of ["Ed25519", "secp256k1", "P-256"] as const) {
      const k = keyOn(curve);
      const s = statementFor(k.didKey);
      const vm = `${k.didKey}#${k.multibase}`;
      const jws = k.jws(s.text);
      expect(await signer.parse(`${jws.slice(0, 40)}\n${jws.slice(40)}\n`, s)).toEqual({ method: "jws", vm, jws });
      const sig = k.raw(utf8Encode(s.text));
      expect(await signer.parse(`#${k.multibase} ${hex(sig)}`, s)).toEqual({ method: "sig", vm, sig: b64u(sig) });
      if (curve !== "Ed25519") {
        const der = (curve === "secp256k1" ? secp256k1 : p256).Signature.fromBytes(sig, "compact").toBytes("der");
        expect(await signer.parse(btoa(String.fromCharCode(...der)), s)).toEqual({ method: "sig", vm, sig: b64u(sig) });
      }
      await expect(verifyIdentity([did], s, await signer.parse(hex(sig), s), ctxOf(refuse))).resolves.toMatchObject({ subject: k.didKey, source: expect.stringContaining("did:key") });
    }
  });

  it("refuses a signature by a key the DID does not list for authentication or assertionMethod", async () => {
    const net = webNetwork(), k = keyOn("Ed25519");
    net.files.set("/.well-known/did.json", JSON.stringify(document(WEB, [{ fragment: "delegate", jwk: k.jwk, rel: [] }])));
    const s = statementFor(WEB);
    const evidence: DidEvidence = { method: "jws", vm: `${WEB}#delegate`, jws: k.jws(s.text) };
    await expect(verifyIdentity([did], s, evidence, ctxOf(net.fetch))).rejects.toThrow(/not list under authentication or assertionMethod/);
  });

  it("refuses evidence naming another key than the one that signed, and publishing for a did:key", async () => {
    const net = webNetwork(), a = keyOn("Ed25519"), b = keyOn("Ed25519");
    net.files.set("/.well-known/did.json", JSON.stringify(document(WEB, [{ fragment: "a", jwk: a.jwk }, { fragment: "b", jwk: b.jwk }])));
    const s = statementFor(WEB);
    await expect(verifyIdentity([did], s, { method: "jws", vm: `${WEB}#b`, jws: a.jws(s.text) }, ctxOf(net.fetch))).rejects.toThrow(/another key/);
    const k = keyOn("Ed25519");
    await expect(verifyIdentity([did], statementFor(k.didKey), { method: "file" }, ctxOf(refuse))).rejects.toThrow(/did:web/);
    expect(() => (did.signers.find(x => x.id === "file") as { instructions(s: IdentityStatement): unknown }).instructions(statementFor(k.didKey))).toThrow(/did:web only/);
  });

  it("parses evidence strictly", () => {
    const vm = `${WEB}#k`;
    for (const bad of [
      { method: "jws", vm, jws: "x".repeat(5000) }, { method: "jws", vm: "#k", jws: "a.b.c" }, { method: "sig", vm, sig: "abc" },
      { method: "file", extra: 1 }, { method: "dns" }, { method: "sig", vm, sig: "A".repeat(86), x: 1 },
    ]) expect(() => did.parseEvidence(bad), JSON.stringify(bad).slice(0, 60)).toThrow(/not DID proof evidence/);
    expect(did.parseEvidence({ method: "service" })).toEqual({ method: "service" });
  });

  it("writes instructions for the DID's own curve: jose, @noble/curves and OpenSSL, with the exact statement", () => {
    const ed = keyOn("Ed25519"), secp = keyOn("secp256k1");
    const s = statementFor(ed.didKey);
    const steps = (signer as { instructions(s: IdentityStatement): { steps: { text: string; copy?: string }[] } }).instructions(s).steps;
    expect(steps[0].copy).toBe(s.text);
    expect(steps.map(x => x.copy ?? "").join("\n")).toMatch(/CompactSign[\s\S]*kid: "did:key:[\s\S]*@noble\/curves\/ed25519\.js[\s\S]*openssl pkeyutl -sign -rawin/);
    const secpSteps = (signer as { instructions(s: IdentityStatement): { steps: { text: string; copy?: string }[] } }).instructions(statementFor(secp.didKey)).steps;
    expect(secpSteps.map(x => x.copy ?? "").join("\n")).not.toMatch(/jose/);
    expect(secpSteps.map(x => x.copy ?? "").join("\n")).toMatch(/secp256k1\.js[\s\S]*openssl dgst -sha256 -sign/);
  });

  // The real OpenSSL 3, with nothing else on PATH: the command must not need xxd (vim's, missing on many Linux systems).
  const [bash, openssl] = spawnSync("bash", ["-c", "command -v bash; command -v openssl"], { encoding: "utf8" }).stdout.trim().split("\n");
  const openssl3 = !!openssl && /^OpenSSL 3\./.test(spawnSync(openssl, ["version"], { encoding: "utf8" }).stdout ?? "");
  it.skipIf(!openssl3)("prints an OpenSSL command that needs OpenSSL alone, and whose output is accepted", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ghostly-did-openssl-"));
    try {
      symlinkSync(openssl, join(dir, "openssl"));
      for (const curve of ["Ed25519", "P-256", "secp256k1"] as const) {
        const pair = curve === "Ed25519" ? generateKeyPairSync("ed25519") : generateKeyPairSync("ec", { namedCurve: curve === "P-256" ? "prime256v1" : "secp256k1" });
        const jwk = pair.publicKey.export({ format: "jwk" });
        const x = Buffer.from(jwk.x!, "base64url"), y = jwk.y ? Buffer.from(jwk.y, "base64url") : undefined;
        const pub = y ? Uint8Array.from([y[y.length - 1] & 1 ? 3 : 2, ...x]) : Uint8Array.from(x);
        const prefix = { Ed25519: [0xed, 0x01], secp256k1: [0xe7, 0x01], "P-256": [0x80, 0x24] }[curve];
        const s = statementFor(`did:key:z${base58.encode(Uint8Array.from([...prefix, ...pub]))}`);
        writeFileSync(join(dir, "key.pem"), pair.privateKey.export({ format: "pem", type: "pkcs8" }));
        const steps = (signer as { instructions(s: IdentityStatement): { steps: { text: string; copy?: string }[] } }).instructions(s).steps;
        const command = steps.map(x => x.copy ?? "").find(c => c.includes("openssl"))!;
        const run = spawnSync(bash, ["-c", command], { cwd: dir, encoding: "utf8", env: { PATH: dir } });
        expect(run.stderr, curve).toBe("");
        const evidence = await signer.parse(run.stdout, s);
        await expect(verifyIdentity([did], s, evidence, ctxOf(refuse)), curve).resolves.toMatchObject({ source: expect.stringContaining(`${curve === "Ed25519" ? "Ed25519" : `ECDSA ${curve}`} signature`) });
      }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe("resolving a did:web", () => {
  const k = keyOn("Ed25519");
  const opts = (fetch: IdentityFetch) => ({ fetch, signal: new AbortController().signal });

  it("asks for did.json without following redirects, and refuses one", async () => {
    const net = webNetwork();
    net.files.set("/.well-known/did.json", { status: 301 } as never);
    await expect(resolveDid(WEB, opts(net.fetch))).rejects.toThrow(/redirect/);
    expect(net.asked.filter(a => !a.url.includes("dns-query")).every(a => a.options?.redirect === "error")).toBe(true);
  });

  it("refuses a domain pointing to a private address, without contacting it", async () => {
    const net = webNetwork();
    net.zone.a = { [HOST]: ["10.0.0.8"] };
    net.files.set("/.well-known/did.json", JSON.stringify(document(WEB, [{ fragment: "k", jwk: k.jwk }])));
    await expect(resolveDid(WEB, opts(net.fetch))).rejects.toThrow(/private network/);
    expect(net.asked.some(a => a.url.startsWith(`https://${HOST}/`))).toBe(false);
  });

  it("keeps what this side's network saw from the contact: any host and port, unreachable, an error status, a redirect, a private address", async () => {
    // The contact chooses the did:web, so the host and the port: their answers here are only this side's to see.
    const web = `did:web:${HOST}%3A8443`;
    const net = webNetwork();
    const unreachable = await resolveDid(`did:web:${HOST}%3A22`, opts(async (url, o) => url.includes(":22/") ? Promise.reject(new TypeError("Failed to fetch")) : net.fetch(url, o))).catch((e: unknown) => e);
    expect(unreachable).toBeInstanceOf(IdentityCheckUnavailable);
    expect(String(unreachable)).toMatch(/could not be reached/);
    for (const [status, message] of [[403, /answered 403/], [451, /answered 451/], [302, /redirect/]] as const) {
      clearDidCache();
      net.files.set("/.well-known/did.json", { status } as never);
      const failure = await resolveDid(web, opts(net.fetch)).catch((e: unknown) => e);
      expect(failure, String(status)).toBeInstanceOf(IdentityCheckUnavailable);
      expect(String(failure), String(status)).toMatch(message);
    }
    clearDidCache();
    net.zone.a = { [HOST]: ["10.0.0.8"] };
    await expect(resolveDid(web, opts(net.fetch))).rejects.toThrow(IdentityCheckUnavailable);
    // What the owner's server says about its own file is about the proof, and still said.
    clearDidCache();
    net.zone.a = { [HOST]: ["203.0.113.7"] };
    net.files.delete("/.well-known/did.json");
    const missing = await resolveDid(web, opts(net.fetch)).catch((e: unknown) => e);
    expect(missing).not.toBeInstanceOf(IdentityCheckUnavailable);
    expect(String(missing)).toMatch(/No DID document/);
  });

  it("refuses an oversize document, a missing one, one that is not JSON, and one for another DID", async () => {
    const net = webNetwork();
    net.files.set("/.well-known/did.json", JSON.stringify({ ...document(WEB, [{ fragment: "k", jwk: k.jwk }]), pad: "x".repeat(70 * 1024) }));
    await expect(resolveDid(WEB, opts(net.fetch))).rejects.toThrow(/too large/);
    net.files.delete("/.well-known/did.json");
    await expect(resolveDid(WEB, opts(net.fetch))).rejects.toThrow(/No DID document at https:\/\/id\.example\.com\/\.well-known\/did\.json/);
    net.files.set("/.well-known/did.json", "<html>");
    await expect(resolveDid(WEB, opts(net.fetch))).rejects.toThrow(/not JSON/);
    net.files.set("/.well-known/did.json", JSON.stringify(document("did:web:evil.example.org", [{ fragment: "k", jwk: k.jwk }])));
    await expect(resolveDid(WEB, opts(net.fetch))).rejects.toThrow(/another DID/);
  });

  it("shares one lookup between back-to-back checks", async () => {
    const net = webNetwork();
    net.files.set("/.well-known/did.json", JSON.stringify(document(WEB, [{ fragment: "k", jwk: k.jwk }])));
    await Promise.all([resolveDid(WEB, opts(net.fetch)), resolveDid(WEB, opts(net.fetch))]);
    await resolveDid(WEB, opts(net.fetch));
    expect(net.asked.filter(a => a.url.endsWith("/did.json"))).toHaveLength(1);
  });

  it("a lookup called off by the check that started it leaves a check that joined it its own answer", async () => {
    const net = webNetwork();
    net.files.set("/.well-known/did.json", JSON.stringify(document(WEB, [{ fragment: "k", jwk: k.jwk }])));
    // A slow server: did.json comes when the test says, or the fetch ends with its caller's abort.
    let answer!: () => void;
    const answered = new Promise<void>(resolve => { answer = resolve; });
    let waiting = 0;
    const slow: IdentityFetch = async (url, o) => {
      if (url.endsWith("/did.json")) await new Promise<void>((resolve, reject) => {
        waiting += 1;
        void answered.then(resolve);
        o?.signal?.addEventListener("abort", () => reject(o.signal!.reason), { once: true });
      });
      return net.fetch(url, o);
    };
    const first = new AbortController();
    const firstCheck = resolveDid(WEB, { fetch: slow, signal: first.signal }).catch((e: unknown) => e);
    const joined = resolveDid(WEB, opts(slow));
    await vi.waitFor(() => expect(waiting).toBe(1));
    // The first card scrolled away, or its check ran out of time: the other still waits for the server.
    first.abort();
    await firstCheck;
    answer();
    await expect(joined).resolves.toMatchObject({ method: "web", host: HOST });
  });
});

describe("a Check right after editing the DID document", () => {
  const didJsonReads = (net: ReturnType<typeof webNetwork>) => net.asked.filter(a => a.url.endsWith("/did.json")).length;
  /** The add dialog's checks run on the UI's fetch (the global one): here, the same server. */
  const dialogFetch = (net: ReturnType<typeof webNetwork>) => vi.spyOn(globalThis, "fetch").mockImplementation(async input => {
    const r = await net.fetch(String(input));
    return new Response(r.bytes.length ? r.bytes : null, { status: r.status, headers: { "content-type": r.contentType } });
  });

  it("service: refused before the entry is in did.json, accepted at once after it is added", async () => {
    const net = webNetwork(), k = keyOn("Ed25519");
    const services: object[] = [];
    const write = () => net.files.set("/.well-known/did.json", JSON.stringify(document(WEB, [{ fragment: "k", jwk: k.jwk }], { service: services })));
    write();
    const s = statementFor(WEB);
    // The person's own Check, as the engine's `identities.complete` runs it (`own`).
    const check = async () => verifyIdentity([did], s, await serviceSigner.evidence(s), { ...ctxOf(net.fetch), own: true });
    await expect(check()).rejects.toThrow(/no Ghostly service for this proof/);
    services.push(didGhostlyServiceEntry(WEB, s.binding.key, s.id));
    write();
    await expect(check()).resolves.toMatchObject({ subject: WEB, source: `did:web · service in the did.json of ${HOST}` });
    expect(didJsonReads(net)).toBe(2);
  });

  it("sign: a key added to did.json after the preview read it signs at once", async () => {
    const net = webNetwork(), first = keyOn("Ed25519"), added = keyOn("P-256");
    const write = (keys: { fragment: string; jwk: object }[]) => net.files.set("/.well-known/did.json", JSON.stringify(document(WEB, keys)));
    write([{ fragment: "key-1", jwk: first.jwk }]);
    dialogFetch(net);
    const s = statementFor(WEB);
    await did.subject.preview!(WEB, { signal: new AbortController().signal });
    await expect(signer.parse(added.jws(s.text), s)).rejects.toThrow();
    write([{ fragment: "key-1", jwk: first.jwk }, { fragment: "key-2", jwk: added.jwk }]);
    const evidence = await signer.parse(added.jws(s.text), s);
    expect(evidence).toMatchObject({ method: "jws", vm: `${WEB}#key-2` });
    await expect(verifyIdentity([did], s, evidence, ctxOf(net.fetch))).resolves.toMatchObject({ subject: WEB });
    // The preview, the two Checks; the check after the second Check uses what it read.
    expect(didJsonReads(net)).toBe(3);
  });

  it("a contact's checks of one did:web within 30 s still share one read of did.json, a refused one too", async () => {
    const net = webNetwork(), k = keyOn("Ed25519");
    const listed = statementFor(WEB), removed = statementFor(WEB);
    net.files.set("/.well-known/did.json", JSON.stringify(document(WEB, [{ fragment: "k", jwk: k.jwk }], { service: [didGhostlyServiceEntry(WEB, listed.binding.key, listed.id)] })));
    const contactCheck = (s: IdentityStatement) => verifyIdentity([did], s, { method: "service" }, ctxOf(net.fetch));
    await expect(contactCheck(listed)).resolves.toMatchObject({ subject: WEB });
    await expect(contactCheck(removed)).rejects.toThrow(/no Ghostly service for this proof/);
    await expect(contactCheck(listed)).resolves.toMatchObject({ subject: WEB });
    expect(didJsonReads(net)).toBe(1);
  });
});

describe("resolving a did:dht", () => {
  it("reads the signed record's keys, and refuses one signed by another key or deactivated", async () => {
    const net = dhtNetwork();
    net.publish(net.document);
    const found = await resolveDid(net.didDht, { fetch: net.fetch });
    expect(found.document.keys.map(k => [k.id, k.curve, k.relationships])).toEqual([[`${net.didDht}#0`, "Ed25519", ["authentication", "assertionMethod"]]]);
    expect(found.relay).toBe("https://pkarr.pubky.org");
    clearDidCache();
    const forged: IdentityFetch = async (url, o) => { const r = await net.fetch(url, o); const bytes = r.bytes.slice(); bytes[0] ^= 1; return { ...r, bytes }; };
    await expect(resolveDid(net.didDht, { fetch: forged })).rejects.toThrow(/not signed by the DID's key/);
    clearDidCache();
    const deactivated = async () => ({ document: net.document, metadata: { versionId: "1", updated: "", deactivated: true as const }, relay: "x" });
    await expect(resolveDid(net.didDht, { fetch: net.fetch, dht: deactivated })).rejects.toThrow(/deactivated/);
  });

  it("refuses a DID deactivated on a relay that answers later than one still holding the live record", async () => {
    vi.useFakeTimers();
    try {
      const net = dhtNetwork();
      const ended = signDidDhtPacket(net.identity, encodeDidDhtDeactivated(net.identity.publicKey), 1_800_000_000);
      const live = signDidDhtPacket(net.identity, encodeDidDhtPacket(net.document), 1_700_000_000);
      const fetch: IdentityFetch = async url => {
        const late = url.startsWith("https://pkarr.pubky.app/");
        await new Promise(resolve => setTimeout(resolve, late ? 3_500 : 0));
        return { status: 200, contentType: "application/pkarr.org/relays#payload", text: "", bytes: late ? ended : live };
      };
      const resolving = resolveDid(net.didDht, { fetch });
      const refused = expect(resolving).rejects.toThrow(/deactivated/);
      await vi.advanceTimersByTimeAsync(3_500);
      await refused;
    } finally {
      vi.useRealTimers();
    }
  });

  it("marks relays it could not read as this side's network, not the DID's record: none reached, or none answering", async () => {
    const net = dhtNetwork();
    net.publish(net.document);
    const down: IdentityFetch = async () => { throw new TypeError("Failed to fetch"); };
    await expect(resolveDid(net.didDht, { fetch: down })).rejects.toThrow(IdentityCheckUnavailable);
    clearDidCache();
    const failing: IdentityFetch = async () => ({ status: 503, contentType: "", text: "", bytes: new Uint8Array() });
    await expect(resolveDid(net.didDht, { fetch: failing })).rejects.toThrow(IdentityCheckUnavailable);
    // A relay that answers "not here" is an answer about the DID.
    clearDidCache();
    const missing = await resolveDid(`did:dht:${createIdentity().pubKeyZ32}`, { fetch: net.fetch }).catch((e: unknown) => e);
    expect(missing).not.toBeInstanceOf(IdentityCheckUnavailable);
    expect(String(missing)).toMatch(/No document is published/);
  });
});
