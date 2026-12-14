import { describe, expect, it } from "vitest";
import { labelMisleads, parseMessage } from "../../lib/parse";

// covers: chat.rich.mdlinks

const link = (text: string) => parseMessage(text).flatMap((b) => (b.type === "paragraph" ? b.segments : [])).find((s) => s.type === "atom");

describe("a link's text with a dot that is a right-to-left letter", () => {
  // The Arabic full stop, the Syriac supralinear and sublinear full stops and the Kharoshthi dot: each reads as the
  // dot, and each turns the words around it over on screen ("evil.net۔paypal.com۔").
  const dots = ["۔", "܁", "܂", "\u{10a50}"];

  it("shows the address when a host is read through one, even the link's own", () => {
    for (const dot of dots) {
      const hex = `U+${dot.codePointAt(0)!.toString(16)}`;
      for (const label of [`${dot}paypal.com${dot}evil.net`, `ادخل paypal.com${dot}evil.net`, `ghostly${dot}tools`]) {
        const url = label.startsWith("ghostly") ? "https://ghostly.tools" : "https://paypal.com.evil.net/login";
        expect(labelMisleads(label, url), `${hex} ${label}`).toBe(true);
      }
      expect(link(`[${dot}paypal.com${dot}evil.net](https://paypal.com.evil.net/login)`), hex).toMatchObject({ data: { showUrl: true } });
    }
  });

  it("leaves one that ends a sentence beside the link's own host alone", () => {
    for (const dot of dots) {
      expect(labelMisleads(`ghostly.tools${dot}`, "https://ghostly.tools"), `U+${dot.codePointAt(0)!.toString(16)}`).toBe(false);
      expect(labelMisleads(`مرحبا${dot} ghostly.tools`, "https://ghostly.tools")).toBe(false);
    }
  });
});
