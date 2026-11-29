---
section: For developers / CLI
release: 1.16
---
- Add the engine `EscrowOps` manager, `ghostly escrow` CLI (`propose`, `join`, `status`, `list`, `fund`, `release`, `refund`, `dispute`, `arbitrate`, `cancel`, and `market post|list|close`), Signet/Mutinynet/Testnet4 Esplora watcher with `outspend` settlement verification, WISP 406 human-in-the-loop owner approval gate (`escrowAutoApproveSats` and `escrowOwnerChat`), and structured `escrow.*` events on `ghostly listen --turns` for WISP 208 2-of-3 Taproot escrows.
