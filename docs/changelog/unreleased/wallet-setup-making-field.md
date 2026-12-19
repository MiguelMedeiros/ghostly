---
section: For developers / Wallets
---
- Contract change for scripts: in `engine getState` (and `engine.call` on the CLI's socket), `wallet.setup` may carry
  `making`, the wallet type the default-wallet setup is making right now (`"cashu"`, `"bark"`, ...). It is absent
  between two kinds and once the setup ends, and it is never stored, so a script that reads the setup's fields by name
  is unaffected; one that compares the whole `wallet.setup` object sees the new field while a kind is being made.
