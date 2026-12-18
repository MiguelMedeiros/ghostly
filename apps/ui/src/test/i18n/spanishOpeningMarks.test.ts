import { describe, expect, it } from "vitest";
import { translatorFor } from "../../locales";
import { flatten, LOCALES } from "./locales";

// covers: app.i18n

/** A "?" or "!" that closes a word: not one that stands alone ("después de ? o #") or starts a URL's query. */
const closing = (mark: "?" | "!") => new RegExp(`(?<=\\S)\\${mark}(?=$|[\\s"'),.:;!?…»])`, "g");
const count = (value: string, re: RegExp) => value.match(re)?.length ?? 0;

/**
 * Spanish opens a question with "¿" and an exclamation with "¡". The Mainnet (Beta) dialog's title read
 * "Activar Pagos Protegidos en Mainnet (Beta)?", the one Spanish question in the app without its "¿".
 */
describe("Spanish opens each question and exclamation", () => {
  it("each closing ? and ! in a Spanish string has its ¿ or ¡", () => {
    const bad = [...flatten(LOCALES.es)]
      .filter(([, value]) => typeof value === "string" && (count(value, closing("?")) !== count(value, /¿/g) || count(value, closing("!")) !== count(value, /¡/g)))
      .map(([key, value]) => `${key}: ${value}`);
    expect(bad).toEqual([]);
  });

  it("the Mainnet (Beta) dialog's title", () => {
    expect(translatorFor("es")("settings.escrowMainnetBetaDialogTitle")).toBe("¿Activar Pagos Protegidos en Mainnet (Beta)?");
  });
});
