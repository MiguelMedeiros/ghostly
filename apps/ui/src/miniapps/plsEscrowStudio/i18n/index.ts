import { useEffect, useMemo, useState } from "react";
import { useI18n } from "../../../contexts/I18nContext";
import type { Language } from "../../../lib/settings";
import { translateWith } from "../../../locales/translate";
import en from "./en.json";

export type StudioDict = typeof en;

type NestedKeyOf<T, Prefix extends string = ""> = T extends string
  ? Prefix
  : {
      [K in keyof T & string]: NestedKeyOf<T[K], Prefix extends "" ? K : `${Prefix}.${K}`>;
    }[keyof T & string];

export type StudioKey = NestedKeyOf<StudioDict>;

/**
 * The Studio's strings load the way the app's own locales do: English rides in the Studio's chunk (the types, and the
 * fallback); each other language is a chunk of its own, fetched when the Studio opens in it (`loadStudioLocale`), so
 * the Studio's chunk carries one language, not eight.
 */
const others = import.meta.glob<StudioDict>(["./*.json", "!./en.json"], { import: "default" });
const loaded: Partial<Record<Language, StudioDict>> = { en };
/** The language the Studio last showed: kept on screen while a newly chosen one's strings load. */
let lastShown: Language = "en";

/** `language`'s Studio strings once they are loaded (English always is). */
export function loadedStudioLocale(language: Language): StudioDict | undefined {
  return loaded[language];
}

/** Loads `language`'s Studio strings, once. One that could not be fetched leaves the language shown before, and is asked for again next time. */
export async function loadStudioLocale(language: Language): Promise<void> {
  const load = others[`./${language}.json`];
  if (loaded[language] || !load) return;
  try {
    loaded[language] = await load();
  } catch (error) {
    console.warn(`PLS Escrow Studio's ${language} strings did not load:`, error);
  }
}

/**
 * `s()`: it knows the language it speaks, as the app's `t()` does, so a tab handed only `s` writes its numbers in that
 * language too (the Inspector's "after 52.560 blocks" in Portuguese).
 */
export type StudioTranslate = ((key: StudioKey, params?: Record<string, string | number>) => string) & { readonly language?: Language };

/** The translator for `language`, or English while its strings are not loaded. */
export function studioTranslatorFor(language: Language): StudioTranslate {
  const dict = loaded[language];
  const spoken: Language = dict ? language : "en";
  const raw = translateWith(dict ?? en, spoken) as unknown as (key: string, params?: Record<string, string | number>) => string;
  return Object.assign((key: StudioKey, params?: Record<string, string | number>) => raw(key, params), { language: spoken });
}

/**
 * Returns a localized translator (`s`) scoped strictly inside the lazy `PlsEscrowStudio` chunk, so 0 bytes of Studio
 * copy ever enter the web first-load bundle. The host loads the app language's strings with the Studio's chunk; a
 * language chosen while the Studio is open keeps the one shown before until its own strings arrive.
 */
export function useStudioI18n(): { s: StudioTranslate; language: Language } {
  const { language: chosen } = useI18n();
  const [shown, setShown] = useState<Language>(() => (loaded[chosen] ? chosen : lastShown));
  useEffect(() => {
    if (loaded[chosen]) return;
    let live = true;
    void loadStudioLocale(chosen).then(() => {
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
  const s = useMemo(() => studioTranslatorFor(language), [language]);
  return { s, language };
}
