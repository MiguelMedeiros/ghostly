---
section: Fixed / Wallets
---
- The Protected Payment bar above a chat now links the deposit and the payout to the escrow's own explorer when the
  escrow was given one (`--esplora <url>` on `ghostly escrow propose`, `join`, `fund` or `status`), as the payment's
  card already did. Before, it always linked to the network's default public explorer.
- Contract: `ghostly escrow list --json` and `ghostly escrow status --json` now carry an optional `esploraUrl` field on
  each escrow: the escrow's own explorer URL, normalized, only when it is a valid `https://` URL (or `http://` on
  localhost). Escrows that use the default explorer have no such field.
