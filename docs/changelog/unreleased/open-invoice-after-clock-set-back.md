---
section: Fixed / Wallets
---
- When the device clock is set back (an NTP step, or automatic date and time turned on), an open Cashu invoice or a
  Lightning card's invoice is still checked, about once a minute (every few seconds while the receive screen shows it),
  so a payment made to it in the meantime comes in. Before, it was not checked again, not even with the receive screen
  showing it, for the length of the step.
