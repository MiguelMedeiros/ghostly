---
section: Fixed / CLI
---
- Over the CLI socket, `chat.request`, `escrow.dispute`, `escrow.market.post`, `wallet.mint.add` and `lightning.default` refuse a key they do not take (code `bad_request`, exit 1), naming it and the keys they take (`details.unknown`, `details.takes`), before anything is sent or changed, as the methods that move money do. Before, a misspelt key was dropped and the call went ahead with the default: a misspelt `split` opened a dispute asking for no split, a misspelt `network` asked a contact for test coins or set the Testnet default card, a misspelt `priceSats` posted a listing with no price, and a misspelt `primary` added a mint that is not the primary. The `ghostly` commands send only the keys these take and work as before.
