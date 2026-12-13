---
section: Fixed / Wallets
---
- Protected Payments with several escrows on Signet, Testnet4 or Testnet no longer wait on a down `blockstream.info` once per escrow: checks that were waiting their turn when it stopped answering go to `mempool.space` first, so six escrows show their state after one timeout, not three.
