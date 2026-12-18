---
section: Fixed / Wallets
---
- An open invoice from a Lightning card stays open while the card's node says so (LND, Core Lightning), even when this device's clock runs ahead: before, a clock ahead past the invoice's expiry (a manual change, or a clock not yet corrected by a time sync) marked it expired for good, so after the clock was set right a payment made within its hour was never seen, and the invoice still read Expired with no received notice.
