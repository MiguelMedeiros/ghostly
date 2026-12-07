// covers: apps.pls-escrow-studio, app.i18n
import { describe, expect, it } from "vitest";
import { formatAmount } from "../../lib/amount";
import type { Language } from "../../lib/settings";
import { loadStudioLocale, loadedStudioLocale, studioTranslatorFor } from "../../miniapps/plsEscrowStudio/i18n";
import { LANGUAGES, flatten } from "../i18n/locales";

// Every language's Studio strings, loaded the way the host loads the app language's before it shows the Studio.
await Promise.all(LANGUAGES.map(loadStudioLocale));
const studio = (language: Language) => flatten(loadedStudioLocale(language));

/**
 * The Studio's counted strings, said for 1 and for 2: an arbitrator listing with a 1-sat fee (MarketTab), a contract
 * locking 1 sat (BuilderTab), a script tree of one leaf (InspectorTab). Without their forms for 1 they read "Fee: 1 test
 * sats" and "(1 paths)". Italian writes "sat di prova" and Arabic "ساتوشي تجريبي" for every count, as the rest of the
 * Studio does; their paths change.
 */
const SAID: Record<"en" | "pt" | "fr" | "es" | "it" | "ar", Record<"fee" | "collateral" | "leaves", readonly [one: string, two: string]>> = {
  en: {
    fee: ["Fee: 1 test sat", "Fee: 2 test sats"],
    collateral: ["Total Locked Collateral: 1 test sat", "Total Locked Collateral: 2 test sats"],
    leaves: ["Tapscript Merkle Leaves (1 path)", "Tapscript Merkle Leaves (2 paths)"],
  },
  pt: {
    fee: ["Taxa: 1 sat de teste", "Taxa: 2 sats de teste"],
    collateral: ["Garantia Total Bloqueada: 1 sat de teste", "Garantia Total Bloqueada: 2 sats de teste"],
    leaves: ["Folhas Merkle Tapscript (1 caminho)", "Folhas Merkle Tapscript (2 caminhos)"],
  },
  fr: {
    fee: ["Frais\u00a0: 1 sat de test", "Frais\u00a0: 2 sats de test"],
    collateral: ["Garantie Totale Verrouillée\u00a0: 1 sat de test", "Garantie Totale Verrouillée\u00a0: 2 sats de test"],
    leaves: ["Feuilles Merkle Tapscript (1 chemin)", "Feuilles Merkle Tapscript (2 chemins)"],
  },
  es: {
    fee: ["Tarifa: 1 sat de prueba", "Tarifa: 2 sats de prueba"],
    collateral: ["Garantía Total Bloqueada: 1 sat de prueba", "Garantía Total Bloqueada: 2 sats de prueba"],
    leaves: ["Hojas Merkle Tapscript (1 ruta)", "Hojas Merkle Tapscript (2 rutas)"],
  },
  it: {
    fee: ["Commissione: 1 sat di prova", "Commissione: 2 sat di prova"],
    collateral: ["Garanzia Totale Bloccata: 1 sat di prova", "Garanzia Totale Bloccata: 2 sat di prova"],
    leaves: ["Foglie Merkle Tapscript (1 percorso)", "Foglie Merkle Tapscript (2 percorsi)"],
  },
  ar: {
    fee: ["الأتعاب: 1 ساتوشي تجريبي", "الأتعاب: 2 ساتوشي تجريبي"],
    collateral: ["إجمالي الضمان المحجوز: 1 ساتوشي تجريبي", "إجمالي الضمان المحجوز: 2 ساتوشي تجريبي"],
    leaves: ["أوراق Tapscript Merkle (مسار واحد)", "أوراق Tapscript Merkle (مساران)"],
  },
};

/** Each tab's call, as it makes it: the amount written in the language (`formatAmount`), the leaves counted. */
const say = (language: Language, n: number) => {
  const s = studioTranslatorFor(language);
  return {
    fee: s("market.feeLabel", { sats: formatAmount(n, language) }),
    collateral: s("builder.totalCollateralLabel", { sats: formatAmount(n, language) }),
    leaves: s("inspector.leavesHeading", { count: n }),
  };
};

describe("PLS Escrow Studio's counted strings, said for 1", () => {
  it.each(Object.keys(SAID) as (keyof typeof SAID)[])("%s: a 1-sat fee, 1 sat locked and a one-leaf tree in the singular, 2 in the plural", (language) => {
    const want = SAID[language];
    expect(say(language, 1)).toEqual({ fee: want.fee[0], collateral: want.collateral[0], leaves: want.leaves[0] });
    expect(say(language, 2)).toEqual({ fee: want.fee[1], collateral: want.collateral[1], leaves: want.leaves[1] });
  });

  it("reads \"1.000\" in Portuguese as a thousand, in the plural", () => {
    expect(say("pt", 1_000).fee).toBe("Taxa: 1.000 sats de teste");
  });
});

/** The places a Studio string's only number is handed in: translate.ts `pluralForm` says the string for that number. */
// 1.17.x: the Inspector's CSV recovery line hands `blocks` in as text, not as a count (its forms for 1 came with #9901,
// dev only), so `{{blocks}}` is not a counted place here.
const COUNTED_PLACES = ["{{count}}", "{{sats}}"];
/**
 * Languages whose words change at 1 (Arabic's too: "مسار واحد"), where a key said for any count needs its `_one` form.
 * Italian and Arabic write the Studio's unit alike for every amount; their `_one` says so, and the Studio's own key check
 * (plsEscrowStudio.test.tsx) asks every language for each English form.
 */
const SINGULAR_AT_ONE = ["en", "es", "fr", "it", "pt", "ar"] as const;

const pluralBase = (key: string) => /^(.+)_(zero|one|two|few|many|other)$/.exec(key)?.[1];
const placeholders = (text: string) => [...new Set(text.match(/\{\{\w+\}\}/g) ?? [])];
/** English Studio keys said for one number alone: the count, an amount of sats, a number of blocks. */
const counted = [...studio("en")]
  .filter(([key, value]) => !pluralBase(key) && typeof value === "string" && placeholders(value).length === 1 && COUNTED_PLACES.includes(placeholders(value)[0]!))
  .map(([key]) => key)
  .sort();

describe("the Studio's dictionaries, checked as the app's are (countOfOne)", () => {
  it("find the Studio's counted strings", () => {
    expect(counted).toEqual(expect.arrayContaining(["builder.totalCollateralLabel", "inspector.leavesHeading", "market.feeLabel"]));
  });

  it("give every string said for one number its form for 1 in English, Spanish, French, Italian, Portuguese and Arabic", () => {
    const missing = SINGULAR_AT_ONE.flatMap((language) => {
      const dict = studio(language);
      return counted.filter((key) => !dict.has(`${key}_one`)).map((key) => `${language} ${key}`);
    });
    expect(missing).toEqual([]);
  });
});
