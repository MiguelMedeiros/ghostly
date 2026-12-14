// covers: apps.pls-escrow-studio
import { describe, expect, it } from "vitest";
import {
  WISP208_GOLDEN_VECTOR,
  demoTestSecretKey,
  extractPlsMarketBlocksFromText,
  formatPlsEscrowBlock,
  formatPlsMarketBlock,
  parsePlsEscrowBlock,
  signPlsMarketListing,
} from "../../miniapps/plsEscrowStudio/codec";

// A fence line may carry a line break character that is not its line ending: a CR before the CRLF, or U+2028 /
// U+2029 after the fence. The chat (the engine, the card and the timeline) still reads the block; so does the Studio.
const STRAYS: [string, string][] = [
  ["a stray CR", "\r\r\n"],
  ["U+2028", "\u2028\n"],
  ["U+2029", "\u2029\n"],
];

const { block: escrowBlock } = formatPlsEscrowBlock({
  title: WISP208_GOLDEN_VECTOR.title,
  network: "signet",
  collateralType: "taproot-v0",
  amountSats: WISP208_GOLDEN_VECTOR.amountSats,
  termsHash: WISP208_GOLDEN_VECTOR.termsHash,
  buyerXonly: WISP208_GOLDEN_VECTOR.buyerXonly,
  sellerXonly: WISP208_GOLDEN_VECTOR.sellerXonly,
  arbitratorXonly: WISP208_GOLDEN_VECTOR.arbitratorXonly,
});

const marketBlock = formatPlsMarketBlock(
  signPlsMarketListing(demoTestSecretKey("fence-line-breaks"), {
    id: "pls-fence-line-breaks",
    listingType: "arbitrator",
    title: "Fence Line Breaks",
    summary: "A listing whose fence lines carry an extra line break character.",
    description: "Fence scan test.",
    priceSats: 500,
    status: "active",
    createdAt: 1_760_000_500,
  }),
);

/** `block` with `stray` ending its opening or its closing fence line (then a line of text, so the trim keeps it). */
function withStray(block: string, stray: string, at: "open" | "close"): string {
  const lines = block.split("\n");
  if (at === "open") return `${lines[0]}${stray}${lines.slice(1).join("\n")}`;
  return `${block}${stray}sent with the Studio`;
}

describe("PLS Escrow Studio reads a fence line with an extra line break character as the chat does", () => {
  it("verifies a pls-escrow block whose opening or closing fence line carries one", () => {
    const plain = parsePlsEscrowBlock(escrowBlock);
    expect(plain.ok).toBe(true);
    for (const [, stray] of STRAYS) {
      for (const at of ["open", "close"] as const) {
        const text = withStray(escrowBlock, stray, at);
        expect(text).not.toBe(escrowBlock);
        expect({ at, stray, result: parsePlsEscrowBlock(text) }).toEqual({ at, stray, result: plain });
      }
    }
  });

  it("lists a pls-market block whose opening or closing fence line carries one", () => {
    const plain = extractPlsMarketBlocksFromText(marketBlock);
    expect(plain.valid).toHaveLength(1);
    expect(plain.errors).toEqual([]);
    for (const [, stray] of STRAYS) {
      for (const at of ["open", "close"] as const) {
        const text = withStray(marketBlock, stray, at);
        expect({ at, stray, result: extractPlsMarketBlocksFromText(text) }).toEqual({ at, stray, result: plain });
      }
    }
  });
});
