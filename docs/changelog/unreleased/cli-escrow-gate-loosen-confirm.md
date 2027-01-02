---
section: Fixed / CLI
release: 1.21
---
- CLI: loosening the escrow owner approval gate (WISP 406) now needs the owner's confirmation. Raising `escrowAutoApproveSats`, or clearing or changing `escrowOwnerChat`, with `ghostly settings set` (or `engine updateSettings`) needs `--confirm`, and also `--confirm-real` while Mainnet (Beta) escrow is on. Before, either went through with nothing asked, and every later escrow action passed on `--confirm` alone. Lowering the amount or setting an owner chat where none was needs neither. Contract change: such a call is now refused with code `confirm` (exit 5, `details.settings` and `details.mainnet`) where it used to go on; the socket's `settings.set` and `engine.call` take the new keys `confirm` and `confirmReal`.
