// covers: payments.escrow.engine
import "fake-indexeddb/auto";
import { bech32m } from "@scure/base";
import { expect, it, vi } from "vitest";
import { EscrowOps } from "../src/engine/escrowOps";
import type { GhostlyNode } from "../src/engine/node";

// Every payout key derived ends in its address's encoding.
vi.mock("@scure/base", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@scure/base")>();
  return { ...actual, bech32m: { ...actual.bech32m, encode: vi.fn(actual.bech32m.encode) } };
});

const me = "a".repeat(52), peer = "b".repeat(52), arbitrator = "c".repeat(52);

/** An engine whose master seed is open and that holds `count` escrows where it is the buyer, paid out to its own wallet. */
function opsWith(count: number): EscrowOps {
  const links = new Map([["chat1", { stored: { id: "chat1", peerPubKeyZ32: peer }, myPubKeyZ32: me }]]);
  const node = { options: {}, settings: {}, links, groups: { view: () => undefined, views: () => [] } };
  const ops = new EscrowOps(node as unknown as GhostlyNode);
  const inside = ops as unknown as { records: Map<string, unknown>; masterSeedHex: string };
  inside.masterSeedHex = "11".repeat(32);
  for (let i = 0; i < count; i++) {
    inside.records.set(`e${i}`, {
      id: `e${i}`, linkId: "chat1", cardOwnerIsMe: true, addressMismatch: false, explorerUrls: [], rejectedFrames: 0, pollFailures: 0,
      machine: {
        id: `e${i}`, title: "Lamp", state: i % 2 ? "settled" : "funded_confirmed", network: "testnet", collateralType: "btc",
        amountSats: 1_000, sellerBondSats: 0, totalCollateralSats: 1_000, minConfirmations: 1, confirmations: 3, timelockBlocks: 144,
        termsHash: "00", verifiedUtxos: [], updatedAt: i,
        roles: {
          buyer: { peer: me, xonly: "x", payoutAddress: "tb1pqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq" },
          seller: { peer, xonly: "y" },
          arbitrator: { peer: arbitrator, xonly: "z" },
        },
      },
    });
  }
  return ops;
}

it("each state's escrow summaries derive no payout key the last state already derived", () => {
  const ops = opsWith(5);
  const first = ops.summaries();
  expect(first.map((s) => s.fallbackPayoutAddress)).toEqual(first.map(() => expect.stringMatching(/^tb1p/)));
  vi.mocked(bech32m.encode).mockClear();
  for (let i = 0; i < 10; i++) expect(ops.summaries()).toEqual(first);
  // Each summary of these derived three keys again (the v1 and the legacy key, then the v1 address), ~3 ms: 150 here.
  expect(bech32m.encode).not.toHaveBeenCalled();
  ops.stop();
});
