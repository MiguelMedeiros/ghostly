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
