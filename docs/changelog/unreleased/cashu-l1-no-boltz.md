---
section: Fixed / Wallets
---
- Cashu to Bitcoin Layer 1: a mint that can't pay out on-chain itself (no NUT-05 `onchain`) now says so before the
  quote ("This mint can't pay out to Bitcoin directly."), instead of a Boltz swap quote that could only fail: Boltz
  has turned its swaps off. Withdrawals already started through Boltz still finish or refund as before.
  `ghostly wallet withdraw-onchain` and its socket method answer this case with error code `refused` (exit 1), where
  1.17 answered `unavailable` on Mainnet, Mutinynet and testnet, and `bad_request` on signet.
