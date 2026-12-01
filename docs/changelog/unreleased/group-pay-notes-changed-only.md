---
section: Fixed / Wallets
---
- A payment change on a device with many payments in groups no longer rebuilds every group payment's note to find the one that changed: only the payments that changed, and the requests and payments that name them, are looked at again (17 ms → 0.5 ms per change at 5,000 group payments).
