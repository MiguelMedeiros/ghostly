// covers: apps.pls-escrow-studio
import { screen } from "@testing-library/react";
import { beforeAll, describe, expect, it } from "vitest";
import { ESCROW_LIMITS, sanitizeDisplayText } from "@ghostly/core";
import { PlsEscrowStudio } from "../../miniapps/plsEscrowStudio/PlsEscrowStudio";
import {
  WISP208_GOLDEN_VECTOR,
  demoTestSecretKey,
  escrowXonlyPubkeyFromSecret,
  formatPlsEscrowBlock,
} from "../../miniapps/plsEscrowStudio/codec";
import { loadStudioLocale } from "../../miniapps/plsEscrowStudio/i18n";
import { renderApp } from "../render";

/*
 * The Builder's contract title is the escrow card's title, and the engine keeps 120 code points of it once the hidden
 * characters are gone (`cleanLine`). The field's maxLength and the codec's check counted UTF-16 units: 60 🎨 filled the
 * field, and a cut could leave half of one.
 */

const MAX = ESCROW_LIMITS.maxTitleChars;
const FAMILY = "👨‍👩‍👧‍👦"; // 7 code points, 11 UTF-16 units

const golden = {
  network: "signet" as const,
  collateralType: "taproot-v0" as const,
  amountSats: WISP208_GOLDEN_VECTOR.amountSats,
  termsHash: WISP208_GOLDEN_VECTOR.termsHash,
  buyerXonly: WISP208_GOLDEN_VECTOR.buyerXonly,
  sellerXonly: WISP208_GOLDEN_VECTOR.sellerXonly,
  arbitratorXonly: WISP208_GOLDEN_VECTOR.arbitratorXonly,
};

async function paste(text: string) {
  const r = renderApp(<PlsEscrowStudio initialMode="advanced" onClose={() => {}} />, { language: "en" });
  await r.user.click(screen.getByTestId("pls-load-golden"));
  const input = screen.getByTestId("pls-input-title") as HTMLInputElement;
  await r.user.clear(input);
  await r.user.paste(text);
  return { ...r, input };
}

beforeAll(async () => {
  await loadStudioLocale("en");
});

describe("PLS Escrow Studio's Builder counts a contract title's characters as the engine does", () => {
  it("the codec takes a title of 120 emoji whole, and refuses 121", () => {
    const { envelope } = formatPlsEscrowBlock({ ...golden, title: "🎨".repeat(MAX) });
    expect(envelope.spec.title).toBe("🎨".repeat(MAX));
    expect(sanitizeDisplayText(envelope.spec.title, MAX)).toBe(envelope.spec.title);
    expect(() => formatPlsEscrowBlock({ ...golden, title: "🎨".repeat(MAX + 1) })).toThrow("Missing or invalid contract title");
    // The hidden characters the engine drops are not counted.
    expect(formatPlsEscrowBlock({ ...golden, title: `⁦${"🎨".repeat(MAX)}⁩` }).envelope.spec.title).toContain("🎨".repeat(MAX));
  });

  it("a signed proposal carries all 120 emoji through the engine's own check", () => {
    const buyerSk = demoTestSecretKey("title-length-buyer");
    const { envelope } = formatPlsEscrowBlock({
      ...golden,
      buyerXonly: escrowXonlyPubkeyFromSecret(buyerSk),
      proposerSecretKey: buyerSk,
      title: "🎨".repeat(MAX),
    });
    expect(envelope.propose?.title).toBe("🎨".repeat(MAX));
  });

  it("the field takes 120 emoji and the contract derives with all of them", async () => {
    const r = await paste("🎨".repeat(MAX));
    expect(r.input.value).toBe("🎨".repeat(MAX));
    expect(r.input).not.toHaveAttribute("maxLength");
    expect(screen.queryByTestId("pls-builder-error")).toBeNull();
    expect(screen.getByTestId("pls-builder-derived")).toBeInTheDocument();
  });

  it("a paste of 121 emoji keeps 120 whole ones, and a keystroke with no room changes nothing", async () => {
    const r = await paste("🎨".repeat(MAX + 1));
    expect(r.input.value).toBe("🎨".repeat(MAX));
    await r.user.type(r.input, "x");
    expect(r.input.value).toBe("🎨".repeat(MAX));
  });

  it("never keeps half an emoji or part of a family", async () => {
    const half = await paste(`a${"🎨".repeat(MAX)}`);
    expect(half.input.value).toBe(`a${"🎨".repeat(MAX - 1)}`);
    half.unmount();

    const family = await paste(`${"a".repeat(MAX - 5)}${FAMILY}`);
    expect(family.input.value).toBe("a".repeat(MAX - 5));
    expect(family.input.value).not.toMatch(/[‍\uD800-\uDFFF]/);
  });
});
