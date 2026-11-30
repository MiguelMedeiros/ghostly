---
section: For developers / Wallets
release: 1.17
---
- Add zero-WASM Cashu to Bitcoin Layer 1 withdrawal primitives in `@ghostly/core` (`packages/core/src/cashuOnchainSwap.ts`): Boltz v2 Taproot Reverse Submarine Swap secret generation, BOLT11 `paymentHash` and amount verification, BIP-327 MuSig2 key aggregation, independent `swapTree` and `lockupAddress` verification, SegWit v1 script-path claim transaction construction and witness verification, Cashu NUT-05 and NUT-30 `method: "onchain"` capability detection and melt quote codecs, fee and dust-floor calculators, and strict Testnet/Signet vs Mainnet network isolation.
