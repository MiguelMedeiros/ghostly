---
section: Fixed / CLI
---
- Over the CLI socket, `chat.pay`, `chat.request`, `wallet.receive` and `pay` take a whole `amount` (from 1), and `pay` and `chat.payRequest` a whole `maxFee` (from 0): a fraction is refused as `bad_request` ("amount must be a whole number from 1 to 9007199254740991"), as the `ghostly` commands' flags refuse it, before the wallet is asked to move money. Before, the fraction reached the wallet: an amount was refused there as an engine error, and a `maxFee` of `0.5` was taken as a cap. A USDT `amount` given as text ("0.25") to `chat.request` is still USDT.
