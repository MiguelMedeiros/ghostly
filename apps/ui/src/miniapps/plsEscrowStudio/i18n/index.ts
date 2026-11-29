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

export type StudioDict = typeof en;

type NestedKeyOf<T, Prefix extends string = ""> = T extends string
  ? Prefix
  : {
      [K in keyof T & string]: NestedKeyOf<T[K], Prefix extends "" ? K : `${Prefix}.${K}`>;
    }[keyof T & string];

export type StudioKey = NestedKeyOf<StudioDict>;

export const STUDIO_LOCALES: Record<Language, StudioDict> = {
  ar: ar as unknown as StudioDict,
  en,
  es,
  fr,
  it,
  ja,
  pt,
  zh,
};

export type StudioTranslate = (key: StudioKey, params?: Record<string, string | number>) => string;

export function studioTranslatorFor(language: Language): StudioTranslate {
  const dict = STUDIO_LOCALES[language] ?? en;
  const raw = translateWith(dict, language) as unknown as (
    key: string,
    params?: Record<string, string | number>,
  ) => string;
  return (key, params) => raw(key, params);
}

/**
 * Returns a localized translator (`s`) scoped strictly inside the lazy `PlsEscrowStudio` chunk,
 * so 0 bytes of Studio copy ever enter the web first-load bundle while supporting all 8 UI locales.
 */
export function useStudioI18n(): { s: StudioTranslate; language: Language } {
  const { language } = useI18n();
  const s = useMemo(() => studioTranslatorFor(language), [language]);
  return { s, language };
}
