---
section: Fixed / Wallets
---
- Ecash a contact sent you is no longer lost when the mint's first answer to its redeem got lost and the retry gets a
  plain error page (from a proxy in front of the mint, for instance): the redeem stays written down, so the ecash comes
  in once the mint signs the first request, instead of the payment being called refused.
