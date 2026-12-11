---
section: Fixed / CLI
---
- A usage error of `ghostly pin`, `ghostly group call`, `ghostly escrow join`, `ghostly escrow market post` and
  `ghostly escrow propose` (a missing message, `--sfu`, `--chat`, `--role`, `--type` or `--title`) now ends with the
  command's whole usage line, as `ghostly help <command>` shows it. Before, it printed a shorter line of its own that
  left out options such as `--wait`, `--timeout`, `--show-secret`, `--payout-address` and `--network`.
