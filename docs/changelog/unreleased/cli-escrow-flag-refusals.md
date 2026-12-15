---
section: Fixed / CLI
---
- `ghostly escrow` and `ghostly wallet withdraw-onchain` refuse a number flag out of range (`--fee-rate 0.5`, `--amount 0`, `--max-fee 0.5`, `--max-fee-percent 20`) as a usage error that names the flag and its range, before the profile opens. `escrow dispute` without a reason, or with nothing on stdin after `--stdin`, says to give `--reason`.
