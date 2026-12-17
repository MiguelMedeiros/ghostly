---
section: Fixed / Wallets
---
- With the device clock ahead of the mint's by more than what was left of a Cashu Receive invoice's life (a manual
  date change, a clock set forward until the next check, or one set forward while the app was closed), the invoice is kept until its own lifetime has passed on
  this device, so a payment made to it comes in. Before, it was deleted at its next check while it could still be paid,
  and the sats paid to it stayed at the mint.
