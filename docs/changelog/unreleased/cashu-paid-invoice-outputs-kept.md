---
section: Fixed / Wallets
---
- A paid Lightning invoice's ecash is no longer lost when the mint refuses a retry ("quote is pending", or a page from a
  proxy in front of it) while the first request, which got no answer, is still being worked on: the wallet keeps the
  outputs it asked to be signed, so the mint's signatures for them are taken back once it issues them.
