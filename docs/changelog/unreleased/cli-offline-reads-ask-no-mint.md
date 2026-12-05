---
section: Fixed / CLI
---
- CLI: with a Cashu wallet, a read run without a daemon (`ghostly status`, `chat list`, `settings get`, `profile show`, `wallet list`, `payment list` and the other reads that open the profile offline) no longer asks the mint for its info, keysets and keys as it starts, three requests a read whose answers it never used. A bot polling `chat list` every 5 s sent the mint over 2,000 requests an hour from this machine's address. Nor does such a run look for payments, or open a Lightning or Bitcoin source. What the wallets store is read as before.
