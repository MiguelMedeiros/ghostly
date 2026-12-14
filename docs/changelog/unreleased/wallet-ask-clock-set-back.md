---
section: Fixed / Wallets
---
- A pending payment, swap or restored ecash is checked again on time after the device's clock is set back (a time sync correcting a clock that ran ahead, or a manual change), instead of waiting as long as the clock went back: a Lightning payment no longer showed "pending" for a day after a one-day correction.
