---
section: Fixed / Wallets
---
- On a CLI profile with a passphrase, the wallet no longer unlocks every Cashu coin of every mint to show its balance:
  after each payment or wallet change, for each payment request, and at each start (the check of coins a restored
  backup brought back). Only the coins a payment spends or a check asks about are unlocked.
