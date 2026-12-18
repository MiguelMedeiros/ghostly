---
section: Fixed / Wallets
---
- Sending ecash no longer reads and opens every coin of every mint in your wallet two or three times: it opens only the
  free coins of the mints it asks, once. With a passphrase on a CLI profile and a few thousand coins, a send spent about
  a quarter of a second unlocking coins it never used.
