---
section: Fixed / CLI
release: 1.18
---
- CLI: the `call.stalled` and `call.resumed` events give `silentMs` in whole milliseconds, like `call.ended`'s `duration`, and the daemon's log says them the same way. Since 1.11.0 they came with a dozen decimals (`5001.507914999995`).
