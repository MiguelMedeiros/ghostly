import { describe, expect, it } from "vitest";
import { labelMisleads, parseMessage } from "../../lib/parse";

// covers: chat.rich.mdlinks

const link = (text: string) => parseMessage(text).flatMap((b) => (b.type === "paragraph" ? b.segments : [])).find((s) => s.type === "atom");

describe('a link\'s text with a bar that reads as an "l"', () => {
  // The vertical line, divides, Hebrew paseq, the vertical line extension, the broken-circle bar, box drawing light
  // vertical, the light vertical bar, the danda and the halfwidth forms light vertical: a font can draw each as an "l".
  const bars = ["|", "∣", "׀", "⏐", "⏽", "│", "❘", "।", "￨", "｜"];

  it("reads the bar as an l in a host", () => {
    for (const bar of bars) {
      for (const label of [`paypa${bar}.com`, `gmai${bar}.com`]) {
        expect(labelMisleads(label, "https://evil.example/login"), label).toBe(true);
      }
    }
    expect(link("[paypa∣.com](https://evil.example/login)")).toMatchObject({ data: { showUrl: true } });
  });

  it("still reads the bar as a bar when that names another host", () => {
    for (const bar of bars) {
      expect(labelMisleads(`${bar}paypal.com`, "https://lpaypal.com/login"), bar).toBe(true);
      expect(labelMisleads(`secure${bar}paypal.com`, "https://securelpaypal.com/login"), bar).toBe(true);
      expect(labelMisleads(`paypal.com${bar}.secure.net`, "https://paypal.coml.secure.net/login"), bar).toBe(true);
    }
    expect(link("[|paypal.com](https://lpaypal.com/login)")).toMatchObject({ data: { showUrl: true } });
  });

  it("leaves the link's own host, and a bar between words, alone", () => {
    expect(labelMisleads("paypa∣.com", "https://paypal.com")).toBe(false);
    expect(labelMisleads("Docs | ghostly.tools", "https://ghostly.tools/docs")).toBe(false);
    expect(labelMisleads("a | b", "https://evil.example/login")).toBe(false);
  });
});

describe('a link\'s text with more bars that read as an "l"', () => {
  // The vertical box lines, the presentation forms for vertical dashes (NFKC makes them dashes), box drawing heavy
  // vertical, the medium and heavy vertical bars, the dandas and shads of other scripts, the Aegean word separator line,
  // the CJK stroke, the broken bar (and its fullwidth form), the extra-low tone bar, the vertical one-eighth blocks and
  // the double danda.
  const bars = ["⎸", "⎹", "︱", "︲", "︳", "┃", "❙", "❚", "།", "꣎", "꩝", "\u{11047}", "\u{10a56}", "\u{110c0}", "\u{11141}"];
  const more = ["\u{111c5}", "\u{11238}", "\u{1144b}", "\u{115c2}", "\u{11641}", "\u{11c41}", "\u{16a6e}", "\u{10100}", "㇑"];
  const low = ["¦", "￤", "˩", "\u{1fb70}", "\u{1fb75}", "॥"];
  // Box drawing double vertical, the left and right one-eighth blocks, the bracket and parenthesis extensions, the
  // musical single barline and the Tibetan double shad.
  const lines = ["║", "▏", "▕", "⎢", "⎥", "⎜", "⎟", "⎪", "\u{1d100}", "༎"];

  it("reads the bar as an l in a host", () => {
    for (const bar of [...bars, ...more, ...low, ...lines]) {
      const label = `paypa${bar}.com`;
      expect(labelMisleads(label, "https://evil.example/login"), label).toBe(true);
      expect(link(`[${label}](https://evil.example/login)`), label).toMatchObject({ data: { showUrl: true } });
    }
  });

  it("leaves the link's own host, and such a bar between words, alone", () => {
    expect(labelMisleads("paypa︱.com", "https://paypal.com")).toBe(false);
    expect(labelMisleads("Docs ┃ ghostly.tools", "https://ghostly.tools/docs")).toBe(false);
  });
});
