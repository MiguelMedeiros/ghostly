---
section: Fixed / CLI
---
- `ghostly escrow list` without `--chat`, `escrow market list`, and an escrow command naming an id the profile does
  not hold no longer read every chat and group whole: the CLI keeps a list of the messages that carry an escrow or
  marketplace block and reads only those (under 1 ms instead of 65 to 180 ms at 50,000 messages).
