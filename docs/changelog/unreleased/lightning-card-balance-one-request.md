---
section: Fixed / Wallets
---
- A Lightning card on your own LND or Core Lightning node reads its balance with one request every 15 seconds, not
  two: each read also asked the node for its info (network and alias, already checked when the card connects), 480
  requests an hour per card where 240 do.
