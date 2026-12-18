// covers: chat.rich.mdlinks
import { afterEach, describe, expect, it, vi } from "vitest";
import { labelMisleads } from "../../lib/parse";
import { mdLink } from "../../lib/parse/mdlink";

/** What the detector decides for `[label](url)`. */
function accepted(label: string, url: string): boolean | null | undefined {
  const link = `[${label}](${url})`;
  const match = new RegExp(mdLink.pattern.source, mdLink.pattern.flags).exec(link);
  if (!match || match.index !== 0 || match[0].length !== link.length) return undefined;
  return mdLink.accept(match, link, {})?.data.showUrl ?? null;
}

/** How many times `String.prototype.normalize("NFKC")` runs inside `run`. */
function nfkcPasses(run: () => void): number {
  const normalize = vi.spyOn(String.prototype, "normalize");
  run();
  const passes = normalize.mock.calls.filter(([form]) => form === "NFKC").length;
  normalize.mockRestore();
  return passes;
}

afterEach(() => vi.restoreAllMocks());

describe("a link's text goes through NFKC once per distinct reading", () => {
  // Two kinds of narrow space make the check read the text at each width, but taking them out of this text leaves the
  // same text at every width; U+FDFA is a character NFKC makes 18 characters long.
  const label = "\ufdfa".repeat(198) + "\u2003\u200a";

  it("normalizes a text whose readings at every width are the same once", () => {
    let misleads: boolean | undefined;
    expect(nfkcPasses(() => (misleads = labelMisleads(label, "https://a.com")))).toBe(1);
    expect(misleads).toBe(false);
  });

  it("checks a text without formatting markers once, not again as the words the bubble draws", () => {
    let shown: boolean | null | undefined;
    expect(nfkcPasses(() => (shown = accepted(label, "https://a.com")))).toBe(1);
    expect(shown).toBe(false);
  });

  it("still reads each width where the spaces leave different texts", () => {
    // An em space between words and a hair space inside the host: the reading at the hair space's width names it.
    const spaced = "secure\u2003paypal.c\u200aom";
    let misleads: boolean | undefined;
    expect(nfkcPasses(() => (misleads = labelMisleads(spaced, "https://secure.net")))).toBeGreaterThan(1);
    expect(misleads).toBe(true);
  });

  it("still checks the words the bubble draws when markers split a host", () => {
    expect(accepted("paypal.**com**", "https://a.com")).toBe(true);
    expect(accepted("**ghostly**.tools", "https://ghostly.tools")).toBe(false);
  });
});
