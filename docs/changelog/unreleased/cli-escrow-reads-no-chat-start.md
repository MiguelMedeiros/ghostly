---
section: Fixed / CLI
---
- `ghostly escrow list`, `escrow market list` and `escrow status` run with no daemon no longer read every chat's whole
  history before they answer: 1.3 s instead of 2.3 s with 50,000 messages.
