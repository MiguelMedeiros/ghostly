---
section: Fixed / Wallets
---
- A Protected Payment on Signet now asks blockstream.info before mempool.space, and one on Testnet4 falls back to
  blockstream.info's Testnet4 when mempool.space does not answer. Before, on a network where mempool.space hangs,
  every escrow check on Signet waited its full 15 s timeout first, and Testnet4 escrows could not see their deposit
  or settle at all.
