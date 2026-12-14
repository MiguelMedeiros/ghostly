// covers: apps.pls-escrow-studio
import { describe, expect, it } from "vitest";
import {
  ESCROW_LIMITS,
  WISP208_GOLDEN_VECTOR,
  buildPlsUnsignedContract,
  demoTestSecretKey,
  escrowXonlyPubkeyFromSecret,
  parsePlsEscrowBlock,
} from "../../miniapps/plsEscrowStudio/codec";

// A pasted `version: 0` contract verifies only with the one arbitrator and quorum 1 the Studio and the wire support:
// "the address matches these keys" says nothing of an extra arbitrator or a quorum the result never shows.
const secondArbitrator = escrowXonlyPubkeyFromSecret(demoTestSecretKey("inspector-second-arbitrator"));

function contractJson(arbitrators: string[], quorum: number): string {
  const { contract } = buildPlsUnsignedContract({
    buyerXonly: WISP208_GOLDEN_VECTOR.buyerXonly,
    sellerXonly: WISP208_GOLDEN_VECTOR.sellerXonly,
    arbitrators,
    quorum,
    termsHash: WISP208_GOLDEN_VECTOR.termsHash,
    amountSats: ESCROW_LIMITS.dustSats,
    collateralType: "taproot-v0",
    timelockBlocks: 0,
    network: "signet",
  });
  return JSON.stringify(contract);
}

describe("PLS Escrow Studio Inspector: version 0 contract arbitrators", () => {
  it("verifies a contract with one arbitrator and quorum 1", () => {
    const result = parsePlsEscrowBlock(contractJson([WISP208_GOLDEN_VECTOR.arbitratorXonly], 1));
    expect(result.ok).toBe(true);
  });

  it("refuses a contract with a second arbitrator, whatever the quorum", () => {
    for (const quorum of [1, 2]) {
      const result = parsePlsEscrowBlock(contractJson([WISP208_GOLDEN_VECTOR.arbitratorXonly, secondArbitrator], quorum));
      expect(result).toMatchObject({ ok: false, code: "invalid_quorum" });
    }
  });

  it("refuses a one-arbitrator contract whose arbitratorsQuorum is not 1", () => {
    const parsed = JSON.parse(contractJson([WISP208_GOLDEN_VECTOR.arbitratorXonly], 1));
    for (const quorum of [0, 2, "1"]) {
      const result = parsePlsEscrowBlock(JSON.stringify({ ...parsed, collateral: { ...parsed.collateral, arbitratorsQuorum: quorum } }));
      expect(result).toMatchObject({ ok: false, code: "invalid_quorum" });
    }
  });
});
