import { useEffect, useMemo, useState } from "react";
import { useI18n, type Translate } from "../../../contexts/I18nContext";
import { knownErrorText } from "../../../lib/errorText";
import { isolate } from "../../../lib/ownStatus";
import type { Language } from "../../../lib/settings";
import { translateWith } from "../../../locales/translate";
import en from "./en.json";

export type EscrowCardDict = typeof en;

type NestedKeyOf<T, Prefix extends string = ""> = T extends string
  ? Prefix
  : {
      [K in keyof T & string]: NestedKeyOf<T[K], Prefix extends "" ? K : `${Prefix}.${K}`>;
    }[keyof T & string];

export type EscrowCardKey = NestedKeyOf<EscrowCardDict>;

/**
 * The escrow card's strings load the way the PLS Escrow Studio's do: English rides in the card's chunk (the types, and
 * the fallback); each other language is a chunk of its own, fetched with the bar or the create dialog
 * (`loadEscrowCardLocale`), so the card's chunk, which the web install precaches, carries one language, not eight.
 */
const others = import.meta.glob<EscrowCardDict>(["./*.json", "!./en.json"], { import: "default" });
const loaded: Partial<Record<Language, EscrowCardDict>> = { en };
/** The language the card last showed: kept on screen while a newly chosen one's strings load. */
let lastShown: Language = "en";

/** `language`'s card strings once they are loaded (English always is). */
export function loadedEscrowCardLocale(language: Language): EscrowCardDict | undefined {
  return loaded[language];
}

/** Loads `language`'s card strings, once. One that could not be fetched leaves the language shown before, and is asked for again next time. */
export async function loadEscrowCardLocale(language: Language): Promise<void> {
  const load = others[`./${language}.json`];
  if (loaded[language] || !load) return;
  try {
    loaded[language] = await load();
  } catch (error) {
    console.warn(`The escrow card's ${language} strings did not load:`, error);
  }
}

export type EscrowCardTranslate = (
  key: EscrowCardKey,
  params?: Record<string, string | number>,
) => string;

/** The translator for `language`, or English while its strings are not loaded. */
export function escrowCardTranslatorFor(language: Language): EscrowCardTranslate {
  const dict = loaded[language];
  const raw = (dict ? translateWith(dict, language) : translateWith(en, "en")) as unknown as (
    key: string,
    params?: Record<string, string | number>,
  ) => string;
  return (key, params) => raw(key, params);
}

/**
 * Localized translator (`e`) scoped strictly inside the lazy `EscrowCard` chunk, keeping 0 bytes of escrow copy in the
 * web first-load bundle. The bar and the create dialog load the app language's strings with their chunk; a language
 * chosen while they are open keeps the one shown before until its own strings arrive.
 */
export function useEscrowCardI18n(): {
  e: EscrowCardTranslate;
  language: Language;
  dir: "ltr" | "rtl";
} {
  const { language: chosen, dir } = useI18n();
  const [shown, setShown] = useState<Language>(() => (loaded[chosen] ? chosen : lastShown));
  useEffect(() => {
    if (loaded[chosen]) return;
    let live = true;
    void loadEscrowCardLocale(chosen).then(() => {
      if (live && loaded[chosen]) setShown(chosen);
    });
    return () => {
      live = false;
    };
  }, [chosen]);
  const language = loaded[chosen] ? chosen : loaded[shown] ? shown : "en";
  useEffect(() => {
    lastShown = language;
  }, [language]);
  const e = useMemo(() => escrowCardTranslatorFor(language), [language]);
  return { e, language, dir };
}

const LOCALIZED_ERROR_CODES = new Set<keyof EscrowCardDict["errors"]>([
  "address_in_use",
  "address_mismatch",
  "amount_out_of_range",
  "duplicate_pubkey",
  "dust_amount",
  "fee_above_cap",
  "fee_below_relay_floor",
  "foreign_utxo",
  "incomplete_signatures",
  "invalid_address",
  "invalid_collateral_type",
  "invalid_frame",
  "invalid_psbt_or_tx",
  "invalid_pubkey",
  "invalid_quorum",
  "invalid_signature",
  "invalid_terms_hash",
  "invalid_timelock",
  "invalid_transition",
  "mainnet_disabled",
  "mismatched_outputs",
  "network_mismatch",
  "no_wallet",
  "no_wallet_mainnet",
  "unknown_network",
]);

const NETWORK_NAMES = new Set<string>(Object.keys(en.network));

/**
 * Maps `PlsEscrowError` / `validateEscrowPayoutAddress` error codes (and port-serialized messages) to localized strings.
 * `t`, the app's translator, says a wallet's own errors (not enough coins, a source gone) the way the app says them
 * elsewhere; an error none of these know is shown as it came.
 */
export function localizeEscrowError(err: unknown, e: EscrowCardTranslate, t?: Translate): string {
  if (err && typeof err === "object") {
    const rawCode = (err as { code?: unknown }).code;
    if (
      typeof rawCode === "string" &&
      LOCALIZED_ERROR_CODES.has(rawCode as keyof EscrowCardDict["errors"])
    ) {
      return e(`errors.${rawCode as keyof EscrowCardDict["errors"]}`);
    }
  }
  const msg =
    err instanceof Error
      ? err.message
      : err && typeof err === "object" && typeof (err as { reason?: unknown }).reason === "string"
        ? String((err as { reason: string }).reason)
        : String(err);
  if (/No Mainnet on-chain Bitcoin source connected/i.test(msg)) return e("errors.no_wallet_mainnet");
  if (/No Testnet on-chain Bitcoin source connected/i.test(msg)) return e("errors.no_wallet");
  const otherChain = /Your Bitcoin source is on \S+, not (\w+)/i.exec(msg)?.[1];
  if (otherChain) {
    const name = NETWORK_NAMES.has(otherChain) ? e(`network.${otherChain as keyof EscrowCardDict["network"]}`) : otherChain;
    return e("errors.wallet_network", { network: isolate(name) });
  }
  if (/mainnet.+disabled|bc1/i.test(msg)) return e("errors.mainnet_disabled");
  if (/network mismatch|hrp|prefix/i.test(msg)) return e("errors.network_mismatch");
  if (/already bound as|duplicate/i.test(msg)) return e("errors.duplicate_pubkey");
  if (/pinned to another participant/i.test(msg)) return e("errors.invalid_signature");
  if (/already used by escrow|address_in_use/i.test(msg)) return e("errors.address_in_use");
  if (/dust/i.test(msg)) return e("errors.dust_amount");
  if (/payout address|valid.+address|bech32/i.test(msg)) return e("errors.invalid_address");
  return (t && knownErrorText(err, t)) || msg;
}
