---
section: Fixed / CLI
---
- A one-shot `ghostly identity remove` (with no daemon running) starts only the chats the proof is still shared in,
  and no group. Before, it started every saved chat and group first: with 12 chats and 3 groups saved, 34 relay
  requests for a proof shared nowhere (now none) and 34 for one shared in one chat (now 8), spending the relays'
  requests a minute that the next command then waited for.
