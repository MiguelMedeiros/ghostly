import { useMemo } from "react";
import { useI18n } from "../../../contexts/I18nContext";
import type { Language } from "../../../lib/settings";
import { translateWith } from "../../../locales/translate";
import ar from "./ar.json";
import en from "./en.json";
import es from "./es.json";
import fr from "./fr.json";
import it from "./it.json";
import ja from "./ja.json";
import pt from "./pt.json";
import zh from "./zh.json";

export type EscrowCardDict = typeof en;

type NestedKeyOf<T, Prefix extends string = ""> = T extends string
  ? Prefix
  : {
      [K in keyof T & string]: NestedKeyOf<T[K], Prefix extends "" ? K : `${Prefix}.${K}`>;
    }[keyof T & string];

export type EscrowCardKey = NestedKeyOf<EscrowCardDict>;

export const ESCROW_CARD_LOCALES: Record<Language, EscrowCardDict> = {
  ar: ar as unknown as EscrowCardDict,
  en,
  es,
  fr,
  it,
  ja,
  pt,
  zh,
};

export type EscrowCardTranslate = (
  key: EscrowCardKey,
  params?: Record<string, string | number>,
) => string;

export function escrowCardTranslatorFor(language: Language): EscrowCardTranslate {
  const dict = ESCROW_CARD_LOCALES[language] ?? en;
  const raw = translateWith(dict, language) as unknown as (
    key: string,
    params?: Record<string, string | number>,
  ) => string;
  return (key, params) => raw(key, params);
}

/**
 * Localized translator (`e`) scoped strictly inside the lazy `EscrowCard` chunk,
 * keeping 0 bytes of escrow copy in the web first-load bundle across all 8 UI locales.
 */
export function useEscrowCardI18n(): {
  e: EscrowCardTranslate;
  language: Language;
  dir: "ltr" | "rtl";
} {
  const { language, dir } = useI18n();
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
  "invalid_address",
  "invalid_psbt_or_tx",
  "invalid_signature",
  "invalid_terms_hash",
  "invalid_timelock",
  "invalid_transition",
  "mainnet_disabled",
  "network_mismatch",
  "unknown_network",
]);

/** Maps `PlsEscrowError` / `validateEscrowPayoutAddress` error codes (and port-serialized messages) to localized strings. */
export function localizeEscrowError(err: unknown, e: EscrowCardTranslate): string {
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
  if (/mainnet.+disabled|bc1/i.test(msg)) return e("errors.mainnet_disabled");
  if (/network mismatch|hrp|prefix/i.test(msg)) return e("errors.network_mismatch");
  if (/already bound as|duplicate/i.test(msg)) return e("errors.duplicate_pubkey");
  if (/pinned to another participant/i.test(msg)) return e("errors.invalid_signature");
  if (/already used by escrow|address_in_use/i.test(msg)) return e("errors.address_in_use");
  if (/dust/i.test(msg)) return e("errors.dust_amount");
  if (/payout address|valid.+address|bech32/i.test(msg)) return e("errors.invalid_address");
  return msg;
}
