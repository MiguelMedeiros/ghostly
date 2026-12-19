---
section: Fixed / Wallets
---
- An open Ark wallet reads its coins from the Ark server once per refresh, not twice: its expired coins and the date
  its next coin expires come from the same read. That is a third fewer requests to the server every 10 seconds while
  the app is open, an empty wallet too.
