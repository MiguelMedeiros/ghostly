---
section: For developers / Wallets
release: 1.16
---
- Add WISP 208 (`docs/wisps/208-pls-escrow.md`) and the `pls-escrow/1` and `pls-market/1` core verifiers and codecs in `@ghostly/core` (`packages/core/src/plsEscrow.ts`, `packages/core/src/statusCards.ts`): deterministic 2-of-3 Bitcoin Taproot script-tree derivation (`taproot-v0` matching `pls-agent` 0.1.0 byte-for-byte, plus optional `taproot-csv-v1` timelock recovery), `verifyEscrowAddress` mismatch protection, `hashFromJSON` canonical contract digests, BIP-340 role-binding and BIP-342 Tapscript witness verification, spend fee and address-reuse guardrails, monotonic escrow state reduction, BIP-340 signed marketplace listings (`pls-market/1`), `escrow` status cards, and Signet/Mutinynet/Testnet policy enforcement (`ESCROW_MAINNET_ENABLED = false`).
