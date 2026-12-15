---
section: Fixed / CLI
---
- `ghostly escrow list --state` takes only an escrow's states (proposed, joined, funded_mempool, funded_confirmed,
  settling, disputed, settled, cancelled). Another word is now a usage error (exit 2) before the profile opens, naming
  them; over the socket, `escrow.list` refuses it as `bad_request`. Before, a typo such as `--state funded` or
  `--state Settled` printed `{"escrows":[]}` with exit 0, as if there were no escrows.
