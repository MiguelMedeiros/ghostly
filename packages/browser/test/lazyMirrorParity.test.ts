import { describe, expect, it } from "vitest";
import { ACTIVITY_PROVIDERS } from "../src/engine/publicActivity";
import { BUILT_IN_LIGHTNING_IDS, BUILT_IN_ONCHAIN_IDS } from "../src/engine/paymentAdapters/providers/ids";
import { LIGHTNING_PROVIDERS, ONCHAIN_PROVIDERS } from "../src/engine/paymentAdapters/providers/registry";
import { ACTIVITY_READERS } from "../src/profiles/activity";
import { PUBLIC_PROFILE_PROVIDERS } from "../src/profiles/proof";
import { PUBLIC_PROFILE_READERS } from "../src/profiles/readers";
import { oidcProviderIdForIssuer } from "../src/proofs/oidc/issuer";
import { OIDC_PROVIDERS } from "../src/proofs/oidc/providers";
// covers: wallet.instances.create, proofs.public-profile, proofs.public-activity, proofs.oidc

describe("lazy metadata mirrors match their full registries and readers", () => {
  it("BUILT_IN_LIGHTNING_IDS and BUILT_IN_ONCHAIN_IDS match LIGHTNING_PROVIDERS and ONCHAIN_PROVIDERS", () => {
    expect(BUILT_IN_LIGHTNING_IDS).toEqual(LIGHTNING_PROVIDERS.map((d) => d.id));
    expect(BUILT_IN_ONCHAIN_IDS).toEqual(ONCHAIN_PROVIDERS.map((d) => d.id));
  });

  it("PUBLIC_PROFILE_PROVIDERS and ACTIVITY_PROVIDERS match PUBLIC_PROFILE_READERS and ACTIVITY_READERS keys", () => {
    expect([...PUBLIC_PROFILE_PROVIDERS].sort()).toEqual(Object.keys(PUBLIC_PROFILE_READERS).sort());
    expect([...ACTIVITY_PROVIDERS].sort()).toEqual(Object.keys(ACTIVITY_READERS).sort());
  });

  it("oidcProviderIdForIssuer matches every built-in OIDC_PROVIDERS issuer and configured test issuer", () => {
    for (const provider of Object.values(OIDC_PROVIDERS)) {
      expect(oidcProviderIdForIssuer(provider.issuer)).toBe(provider.id);
    }
    expect(oidcProviderIdForIssuer("https://issuer.test", "https://issuer.test")).toBe("test");
    expect(oidcProviderIdForIssuer("https://unknown.example")).toBeUndefined();
  });
});
