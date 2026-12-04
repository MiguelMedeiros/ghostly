---
section: Fixed / Wallets
---
- Paying a Lightning invoice from the Cashu wallet now refuses an invoice that has already expired, with "That invoice
  has expired", before any mint is asked for a quote, as a Lightning card does. An invoice that expires after its quote
  was shown is refused at Pay, before any ecash is set aside, also when the Lightning card is the Cashu mints (the
  app's Pay, a chat request, `ghostly pay`). Before, an expired invoice was quoted and then paid through the mint,
  whose Lightning node could refuse it only after the coins were held for the payment.
