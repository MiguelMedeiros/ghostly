---
section: Fixed / Wallets
---
- Coins sent to the address of an escrow that both buyer and seller cancelled after everyone joined are now seen: the
  escrow moves to funded and the coins can be released or refunded. Before, Ghostly stopped reading a cancelled
  escrow's address, even on `ghostly escrow status <id> --refresh`, so those coins stayed stuck. Its address is read
  every 5 minutes, and hourly after a day.
