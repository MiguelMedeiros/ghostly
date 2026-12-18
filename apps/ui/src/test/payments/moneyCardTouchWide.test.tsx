import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// covers: app.mobile-layout, payments.chat.review

/**
 * A money card in a chat on a touch screen 768 px wide or more (a phone on its side, a tablet): its buttons, the fee
 * field and the review's Approve, Cancel and Payment details are 44 px tall, as on a phone held upright. Sized with
 * `max-md:` alone they were 28-32 px there (Payment details 16 px). `touch:` is `(width < 768px), (pointer: coarse)`
 * (index.css). happy-dom lays nothing out, so these pin the classes.
 */
const SRC = join(fileURLToPath(import.meta.url), "../../..");
const read = (file: string) => readFileSync(join(SRC, file), "utf8");
/** The class strings in `file` that hold `marker`, quoted or in a template. */
function classesWith(file: string, marker: string): string[] {
  const found = [...read(file).matchAll(/["'`]([^"'`\n]*)["'`]/g)].map(m => m[1]!).filter(s => s.includes(marker));
  expect(found, `${file}: ${marker}`).not.toEqual([]);
  return found;
}

describe("a money card's controls on a wide touch screen", () => {
  it.each(["components/PaymentBubble.tsx", "components/InvoiceBubble.tsx", "components/MoneyFormatsBubble.tsx"])(
    "%s: its buttons are 44 px on any touch screen",
    (file) => {
      for (const button of classesWith(file, "px-3 py-1.5")) {
        expect(button).toContain("touch:min-h-11");
        expect(button).not.toContain("max-md:min-h-11");
      }
    },
  );

  it("the payment's fee field is 44 px on any touch screen", () => {
    const [field] = classesWith("components/PaymentBubble.tsx", "block w-20 bg-input-bg");
    expect(field).toContain("touch:min-h-11");
    expect(field).not.toContain("max-md:");
  });

  it("the review's buttons and Payment details are 44 px on any touch screen", () => {
    const [button] = classesWith("components/PaymentReview.tsx", "rounded-lg px-3 py-2");
    const [details] = classesWith("components/PaymentReview.tsx", "cursor-pointer text-text-muted");
    expect(button).toContain("touch:min-h-11");
    expect(details).toContain("touch:min-h-11");
    expect(details).toContain("touch:py-3.5");
    for (const control of [button, details]) expect(control).not.toContain("max-md:");
  });
});
