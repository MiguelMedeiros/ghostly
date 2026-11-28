---
section: Fixed / CLI
---
- `wallet.withdrawOnchain` over the CLI socket now refuses a key it does not take (code `bad_request`, exit 1), naming it and the keys it takes: `amount`, `address`, `mint`, `network`, `feeRate`, `quoteOnly`, `confirmReal`. Before, a misspelt `quoteOnly` (such as `quote_only`) was read as left out and the call withdrew instead of quoting, and a misspelt `feeRate` or `mint` withdrew with the defaults. A socket `confirm` key, which never confirmed anything, is refused the same way. `ghostly wallet withdraw-onchain` sends only these keys and works as before.
