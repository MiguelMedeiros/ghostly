---
section: Fixed / CLI
release: 1.21
---
- CLI: on a Mainnet (Beta) escrow, `escrow fund`, `release`, `refund`, `arbitrate` and `sweep` with `--confirm` (and the engine's escrow calls with `confirmedOwner`) also need `--confirm-real`, as every other Mainnet spend of the CLI does. Before, the same `--confirm` a Testnet script passes signed and broadcast real bitcoin. Contract change: such a call without `--confirm-real` (`confirmReal: true` over the socket) is now refused with code `confirm` (exit 5) where it used to go on; the socket methods `escrow.fund|release|refund|arbitrate|sweep` take the new key `confirmReal`. Testnet escrows and the owner's tap in `escrowOwnerChat` are unchanged.
