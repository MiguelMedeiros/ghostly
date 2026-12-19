---
section: Fixed / Wallets
---
- A Cashu withdrawal to a Bitcoin address that the mint never received now gives its sats back to the balance a few
  minutes after it was sent, whatever the device clock reads. On a clock behind the mint's they stayed set aside (and
  the Cashu wallet could not be removed) until the clock caught up with the mint's quote, a day later on a clock a day
  behind. After the clock stepped forward they could come back while the mint might still pay the withdrawal.
