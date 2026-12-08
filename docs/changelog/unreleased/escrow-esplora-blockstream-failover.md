---
section: Fixed / Wallets
---
- Protected Payments on Signet, Testnet4 and Testnet now ask `blockstream.info` before `mempool.space`, fall back to `blockstream.info` on Testnet4 when `mempool.space` does not answer, and stay on the working server for five minutes instead of waiting on a down server at every check.
