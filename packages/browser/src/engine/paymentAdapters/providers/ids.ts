import { reserveAdapterIds } from "../../../plugins/registry";

/** Built-in wallet provider identifiers and tiny pure helpers kept out of the lazy provider registry chunk. */
export const CASHU_MINT_SOURCE = "cashu-mint";
export const BREEZ_SOURCE = "breez";
export const NWC_SOURCE = "nwc";

/** What an NWC wallet that does not say its name is called. */
export const NWC_UNNAMED = "NWC wallet";

/** A phrase as BIP 39 wants it, however it was typed or pasted. */
export const normalizePhrase = (text = "") => text.trim().toLowerCase().split(/\s+/).join(" ");

/** The wallet's own name in an `nwcAlias` ("" when the wallet did not say one). The host never holds a space. */
export function nwcWalletName(alias: string): string {
  const at = alias.lastIndexOf(" via ");
  const wallet = at > 0 ? alias.slice(0, at) : alias;
  return wallet === NWC_UNNAMED ? "" : wallet;
}

export const BUILT_IN_LIGHTNING_IDS: readonly string[] = [
  CASHU_MINT_SOURCE,
  "fedimint",
  BREEZ_SOURCE,
  NWC_SOURCE,
  "core-lightning",
  "webln",
  "lnd",
];

export const BUILT_IN_ONCHAIN_IDS: readonly string[] = [
  "bitcoind-rpc",
  "bdk",
];

reserveAdapterIds("lightning", BUILT_IN_LIGHTNING_IDS);
reserveAdapterIds("onchain", BUILT_IN_ONCHAIN_IDS);
