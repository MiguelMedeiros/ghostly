import { WALLET_NETWORKS } from "@ghostly/core";
import { STORES, store, wrap } from "../../../shared/idb";
import { CASHU_MINT_SOURCE } from "./ids";
import type { ProviderRegistry } from "./registry";
import { sourceKey } from "./sources";

/**
 * Built-in optional wallet provider descriptors, loaded on first need and not with the app's first load:
 * a profile with only the default Cashu Lightning source never loads the LND, Core Lightning, WebLN,
 * NWC, Breez, Fedimint, bitcoind, or BDK descriptors until a saved source exists or the Wallet page opens.
 */
let registry: ProviderRegistry | undefined;
let loading: Promise<ProviderRegistry> | undefined;

export function loadProviderRegistry(): Promise<ProviderRegistry> {
  return loading ??= import("./providerRegistry").then((m) => {
    registry = m.defaultRegistry();
    return registry;
  }).catch((error: unknown) => {
    loading = undefined;
    throw error;
  });
}

export const providerRegistryLoaded = (): boolean => !!registry;
export const loadedProviderRegistry = (): ProviderRegistry | undefined => registry;

/** True when any network has a saved custom Lightning card/source or any saved on-chain Bitcoin source. */
export async function hasSavedCustomProviders(): Promise<boolean> {
  const settings = await store(STORES.settings, "readonly");
  const checks = await Promise.all(WALLET_NETWORKS.flatMap((network) => [
    wrap<{ cards?: { providerId?: string }[] } | undefined>(settings.get(`lightningCards-${network}`)),
    wrap<{ providerId?: string } | undefined>(settings.get(sourceKey("lightning", network))),
    wrap<unknown>(settings.get(sourceKey("onchain", network))),
  ]));
  for (let i = 0; i < WALLET_NETWORKS.length; i++) {
    const cards = checks[i * 3] as { cards?: { providerId?: string }[] } | undefined;
    if (cards?.cards?.some((c) => typeof c?.providerId === "string" && c.providerId && c.providerId !== CASHU_MINT_SOURCE)) return true;
    const legacy = checks[i * 3 + 1] as { providerId?: string } | undefined;
    if (typeof legacy?.providerId === "string" && legacy.providerId && legacy.providerId !== CASHU_MINT_SOURCE) return true;
    if (checks[i * 3 + 2] !== undefined) return true;
  }
  return false;
}
