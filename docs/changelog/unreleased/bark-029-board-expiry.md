---
section: For users / Wallets
---
- The Bark wallet runs on Second's SDK 0.29 (bark 0.9.1), the Arkade wallet on SDK 0.5.22 and the Spark wallet on Breez SDK 0.29. On Bitcoin, money moved into the Bark wallet (a board) now expires after 432 blocks (about 3 days) instead of the server's whole coin lifetime, and Ghostly renews it with the server while it is open, from 264 blocks before it expires (inside Second's free refresh window). Boarding needs a Bark server on 0.9.1 or later. The Bark page warns about a coin's expiry only once it is inside that renewal window, not for a fresh one. After moving money into the Bark wallet on Bitcoin, handing your wallets to another device waits about a day, until Ghostly has renewed the new coin.
