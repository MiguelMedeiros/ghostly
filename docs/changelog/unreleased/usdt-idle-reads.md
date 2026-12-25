---
section: Fixed / Wallets
---
- A USDT wallet no longer reads its balance from the Ethereum RPC every 8 seconds on every page. It keeps that pace
  while the Wallet page is open or a USDT payment to you is being checked on the chain. Otherwise it reads less and
  less often, down to once every 5 minutes, and reads at once when you open the Wallet page or a payment arrives.
