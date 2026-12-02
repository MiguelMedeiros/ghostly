---
section: Fixed / CLI
---
- `ghostly engine escrowPropose`, `escrowMarketPost`, `escrowDispute` and `escrowCancel` (and the same calls on the daemon's socket) now hold back a title, terms, summary, description or reason that looks like a seed, a private key, a login to a node or a Cashu token, as `escrow propose`, `escrow market post`, `escrow dispute` and `escrow cancel` do: it goes only with `--force`. Before, the raw call sent it to the contact, the group or the community.
