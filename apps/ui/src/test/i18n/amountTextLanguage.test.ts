// covers: app.i18n, wallet.deck
import { act, renderHook } from "@testing-library/react";
import { useState } from "react";
import { describe, expect, it } from "vitest";
import { useAmountText } from "../../hooks/useAmountText";
import type { Language } from "../../lib/settings";

/**
 * An amount field when the app's language changes under it (another tab of the profile, or Settings with a sheet
 * open): the text is written again in the new language from the amount its owner holds, never re-read the new
 * language's way ("1.500" is 1.5 in Portuguese and would be 1500 in English).
 */
function field(language: Language, decimals: number, initial = "") {
  const owned: string[] = [];
  const hook = renderHook(({ language }: { language: Language }) => {
    const [value, setValue] = useState(initial);
    const onChange = (next: string) => { owned.push(next); setValue(next); };
    return { value, ...useAmountText(value, onChange, language, decimals) };
  }, { initialProps: { language } });
  const type = (text: string) => act(() => hook.result.current.change(text));
  const switchTo = (next: Language) => hook.rerender({ language: next });
  return { hook, type, switchTo, owned, now: () => hook.result.current };
}

describe("an amount field when the language changes", () => {
  it("writes an amount typed in English again in Portuguese", () => {
    const f = field("en", 2);
    f.type("1.50");
    f.switchTo("pt");
    expect(f.now().text).toBe("1,50");
    expect(f.now().problem).toBeNull();
    expect(f.now().value).toBe("1.50");
    expect(f.owned).toEqual(["1.50"]);
  });

  it("writes an amount typed in Portuguese again in English, never a thousand times more", () => {
    const f = field("pt", 2);
    f.type("1,5");
    f.switchTo("en");
    expect(f.now().text).toBe("1.5");
    expect(f.now().value).toBe("1.5");

    const g = field("pt", 8);
    g.type("1.500");
    expect(g.now().value, "a thousand and five hundred in Portuguese").toBe("1500");
    g.switchTo("en");
    expect(g.now().text).toBe("1500");
    expect(g.now().value).toBe("1500");

    const h = field("pt", 8);
    h.type("1,500");
    h.switchTo("en");
    expect(h.now().text, "1.5, not 1500").toBe("1.500");
    expect(h.now().value).toBe("1.500");
    expect(h.now().problem).toBeNull();
  });

  it("empties a text that meant nothing clear instead of letting the new language find an amount in it", () => {
    const f = field("en", 2, "3");
    f.type("1,");
    expect(f.now().problem).toBe("unclear");
    expect(f.now().value).toBe("");
    f.switchTo("pt");
    // "1," would read as 1 in Portuguese: an amount never meant.
    expect(f.now().text).toBe("");
    expect(f.now().value).toBe("");
    expect(f.now().problem).toBeNull();

    const g = field("pt", 2);
    g.type("1.5");
    expect(g.now().problem).toBe("unclear");
    g.switchTo("en");
    expect(g.now().text, "not 1.5 read the English way").toBe("");
    expect(g.now().value).toBe("");

    const h = field("en", 0);
    h.type("1.5");
    expect(h.now().problem).toBe("whole");
    h.switchTo("pt");
    expect(h.now().text).toBe("");
    expect(h.now().problem).toBeNull();
  });

  it("keeps an empty field and a zero as they are", () => {
    const f = field("en", 2);
    f.switchTo("pt");
    expect(f.now().text).toBe("");
    const g = field("en", 0, "0");
    g.switchTo("pt");
    expect(g.now().text).toBe("0");
    expect(g.now().value).toBe("0");
  });

  it("keeps every decimal the amount has: whole sats, cents and the eighth decimal of a bitcoin", () => {
    const sats = field("en", 0);
    sats.type("21,000");
    sats.switchTo("pt");
    expect(sats.now().text).toBe("21000");
    expect(sats.now().value).toBe("21000");

    const fiat = field("en", 2);
    fiat.type("1,000.50");
    fiat.switchTo("fr");
    expect(fiat.now().text).toBe("1000,50");
    expect(fiat.now().value).toBe("1000.50");

    const btc = field("pt", 8);
    btc.type("0,00000001");
    btc.switchTo("ja");
    expect(btc.now().text).toBe("0.00000001");
    expect(btc.now().value).toBe("0.00000001");
  });

  it("reads what is typed after the change the new language's way", () => {
    const f = field("en", 2);
    f.type("1.50");
    f.switchTo("pt");
    f.type("2,25");
    expect(f.now().text).toBe("2,25");
    expect(f.now().value).toBe("2.25");
    f.switchTo("en");
    expect(f.now().text).toBe("2.25");
    expect(f.owned).toEqual(["1.50", "2.25"]);
  });
});
