---
section: For developers / Devices
---
- Draft WISP 07 (`docs/wisps/07-companion-sync.md`) and add the pure `companion-sync/1` protocol and delta convergence engine in `@ghostly/core` (`packages/core/src/companionSync.ts`): mutually authenticated forward-secret XChaCha20-Poly1305 channels pinned to enrolled device keys, per-scope monotonic delta logs (`chat:<linkId>`, `group:<groupId>`, `contacts`, `settings`) with compact sequence cursors and bounded catch-up batches, deterministic `(scope, itemId, revision)` convergence, instant device revocation (`deviceRevoked`), and strict refusal of Mainnet wallet keys, proofs and spends.
