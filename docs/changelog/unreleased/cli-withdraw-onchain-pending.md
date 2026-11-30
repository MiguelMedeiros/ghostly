---
section: For users / Wallets
release: 1.17
---
- `ghostly wallet withdraw-onchain` says when a withdrawal has not ended yet (`pending: true` with a `note`: what is set
  aside, and that the wallet finishes it while the profile runs), and `ghostly wallet list` lists the open ones under
  `withdrawals`. Its `expectedOnchainAmountSats` is the amount that reaches the address on both routes; Boltz's lockup
  is `lockupSats`.
