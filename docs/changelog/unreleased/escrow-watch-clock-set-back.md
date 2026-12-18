---
section: Fixed / Wallets
---
- An open Protected Payment is read from the chain again right away when the device's clock is set back (a time sync correcting a clock that ran ahead, or a manual change), also after a restart: before, its funding, confirmations and settlement were not checked for as long as the clock went back, unless you refreshed it by hand.
