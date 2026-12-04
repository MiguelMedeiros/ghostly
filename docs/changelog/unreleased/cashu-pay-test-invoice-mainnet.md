---
section: Fixed / Wallets
---
- Paying a Lightning invoice from the Cashu wallet on Mainnet now refuses an invoice of a test network (testnet,
  signet or regtest) with "That invoice is for regtest, a test network: pay it from a Testnet wallet", as every
  other Lightning source on Mainnet does, before any mint is asked. Before, the real mints were asked for a quote and
  a fee was shown for an invoice they could not pay.
