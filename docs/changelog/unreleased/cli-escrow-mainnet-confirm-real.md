---
section: Fixed / CLI
release: 1.18
---
- CLI: on a Mainnet (Beta) escrow, `escrow fund`, `release`, `refund`, `arbitrate` and `sweep` with `--confirm` (and the engine's escrow calls with `confirmedOwner`) also need `--confirm-real`, as every other Mainnet spend of the CLI does. Before, the same `--confirm` a Testnet script passes signed and broadcast real bitcoin. Testnet escrows and the owner's tap in `escrowOwnerChat` are unchanged.
