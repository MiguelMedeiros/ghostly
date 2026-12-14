import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IdentityCheckUnavailable } from "@ghostly/core";
import { setBrowserHost, type BrowserHost } from "../src/host";
import { did } from "../src/proofs/providers/did";
import { createAtprotoIdentityProvider } from "../src/proofs/providers/atproto";
import { clearDidCache } from "../src/proofs/did";
import { setUiNetworkSource, uiIdentityFetch } from "../src/proofs/uiFetch";
import type { InAppSigner, IdentityStatement } from "../src/proofs/contract";
// covers: proofs.did, proofs.contract

/**
 * The lookups the UI runs itself (a DID card's Look up, the add dialog's DID preview and paste check, a Bluesky account
 * looked up before signing in) ask nothing while Ghostly's network is off, and go through the host's identity fetch
 * (Ghostly Desktop's: public addresses only) where it has one, never the page's.
 */
const WEB = "did:web:id.example.com";
const signal = () => new AbortController().signal;

let page: ReturnType<typeof vi.spyOn<typeof globalThis, "fetch">>;
beforeEach(() => {
  clearDidCache();
  page = vi.spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("the page's fetch"));
});
afterEach(() => {
  vi.restoreAllMocks();
  setUiNetworkSource(() => true);
  setBrowserHost({} as BrowserHost);
});

describe("with Ghostly's network off", () => {
  beforeEach(() => setUiNetworkSource(() => false));

  it("a DID preview asks nothing", async () => {
    await expect(did.subject.preview!(WEB, { signal: signal() })).rejects.toBeInstanceOf(IdentityCheckUnavailable);
    await expect(did.subject.preview!("did:dht:i9xkp8ddcbcg8jwq54ox699wuzxyifsqx4jru45zodqu453ksz6y", { signal: signal() })).rejects.toThrow();
    expect(page).not.toHaveBeenCalled();
  });

  it("the add dialog's paste check asks nothing", async () => {
    const sign = did.signers.find(s => s.id === "sign")!;
    if (sign.kind !== "external-tool") throw new Error("the sign signer pastes back");
    const statement = { binding: { subject: WEB } } as IdentityStatement;
    await expect(sign.parse("a".repeat(86), statement)).rejects.toBeInstanceOf(IdentityCheckUnavailable);
    expect(page).not.toHaveBeenCalled();
  });

  it("a Bluesky account is not looked up before signing in", async () => {
    const close = vi.fn();
    const provider = createAtprotoIdentityProvider({ host: () => ({ platform: "web", open: async () => ({ close }) as never }) });
    const signer = provider.signers[0] as InAppSigner;
    const run = signer.run({ values: { handle: "alice.example.com" }, signal: signal(), onAuthUrl: () => {}, onProgress: () => {} }, async () => ({}) as never);
    await expect(run).rejects.toThrow();
    expect(page).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalled();
  });

  it("nothing is asked before the UI says where the switch is", async () => {
    vi.resetModules();
    const fresh = await import("../src/proofs/uiFetch");
    await expect(fresh.uiIdentityFetch("https://id.example.com/.well-known/did.json")).rejects.toThrow("Offline");
    expect(page).not.toHaveBeenCalled();
  });
});

describe("with Ghostly's network on", () => {
  beforeEach(() => setUiNetworkSource(() => true));

  it("a DID preview goes through the host's identity fetch, never the page's", async () => {
    const host = vi.fn<typeof fetch>().mockRejectedValue(new TypeError("refused: not a public address"));
    setBrowserHost({ identityFetch: host } as unknown as BrowserHost);
    await expect(did.subject.preview!(WEB, { signal: signal() })).rejects.toThrow();
    expect(host).toHaveBeenCalled();
    expect(page).not.toHaveBeenCalled();
  });

  it("a Bluesky account is looked up through the host's identity fetch", async () => {
    const host = vi.fn<typeof fetch>().mockRejectedValue(new TypeError("refused: not a public address"));
    setBrowserHost({ identityFetch: host } as unknown as BrowserHost);
    const provider = createAtprotoIdentityProvider({ host: () => ({ platform: "web", open: async () => ({ close: () => {} }) as never }) });
    const run = (provider.signers[0] as InAppSigner).run({ values: { handle: "alice.example.com" }, signal: signal(), onAuthUrl: () => {}, onProgress: () => {} }, async () => ({}) as never);
    await expect(run).rejects.toThrow();
    expect(host).toHaveBeenCalled();
    expect(page).not.toHaveBeenCalled();
  });

  it("where no browser host says it (the CLI's daemon), through the fetch given with the switch", async () => {
    const daemon = vi.fn<typeof fetch>().mockRejectedValue(new TypeError("refused: not a public address"));
    setUiNetworkSource(() => true, daemon);
    await expect(did.subject.preview!(WEB, { signal: signal() })).rejects.toThrow();
    expect(daemon).toHaveBeenCalled();
    expect(page).not.toHaveBeenCalled();
  });

  it("without a host's identity fetch (a web page), the page's fetch", async () => {
    await expect(uiIdentityFetch("https://id.example.com/.well-known/did.json")).rejects.toThrow("the page's fetch");
    expect(page).toHaveBeenCalledOnce();
  });
});
