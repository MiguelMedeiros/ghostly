---
section: For developers / Wallets
---
- `@ghostly/core` and `EscrowEsploraClient` now support opt-in Bitcoin Mainnet (`bitcoin`, `bc1p...`) Protected Payments behind `allowMainnet: true` (`false` by default), with strict network prefix isolation, `blockstream.info` and `mempool.space` Esplora failover, `mempool.space/tx/<txid>` transaction links, and `/fee-estimates` queries.
