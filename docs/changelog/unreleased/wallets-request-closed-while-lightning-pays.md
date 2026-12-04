---
section: Fixed / Wallets
---
- A contact's request they closed (by removing the wallet it was paid to) while your Lightning payment of it was still
  going through now stays closed if that payment fails, instead of reading open again with Pay, which paid the
  invoice of the wallet they removed. If the payment goes through, the request reads Paid.
