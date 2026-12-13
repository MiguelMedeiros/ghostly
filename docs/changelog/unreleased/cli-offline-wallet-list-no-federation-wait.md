---
section: Fixed / CLI
---
- CLI: with a Fedimint wallet, `ghostly wallet list` and `ghostly wallet history` run without a daemon answer at once instead of waiting 30 s for federations such a run never opens. The Fedimint balance is said as not known (`balance: null`, `status: "reading"`), as it was after the wait. Commands that move money through a federation still wait for it to open.
