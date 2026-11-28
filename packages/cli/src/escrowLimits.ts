import { ESCROW_LIMITS } from "@ghostly/core";

/**
 * The engine's bounds for `escrow propose`, read by its help (commands/escrow.ts) and its checks (escrow.ts), so the
 * three say one range. `timelockBlocks` is 0 (taproot-v0) or 1 to `ESCROW_LIMITS.maxTimelockBlocks` (taproot-csv-v1);
 * `minConfirmations` is `ESCROW_LIMITS.minMinConfirmations` to `ESCROW_LIMITS.maxMinConfirmations` (1 to 144), as
 * packages/core plsEscrow.ts (`escrow.propose` frames) and statusCards.ts (the escrow card) take it. Before, the CLI
 * took up to 65535 blocks and 0 confirmations, which the engine then refused in other words. Its own module: the help
 * loads without the API's.
 */
export const PROPOSE_LIMITS = {
  minConfirmations: { min: ESCROW_LIMITS.minMinConfirmations, max: ESCROW_LIMITS.maxMinConfirmations },
  timelockBlocks: { min: 0, max: ESCROW_LIMITS.maxTimelockBlocks },
} as const;
