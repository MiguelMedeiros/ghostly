---
section: Fixed / CLI
---
- `ghostly help` refuses what every other command refuses, with the same usage error and exit 2: a global option with
  no value (`ghostly help -p`, `ghostly help chat --home`: `--profile needs a value`) and an unknown option
  (`ghostly help --jsn chat`: `Unknown option --jsn for ghostly help (ghostly help help)`, naming the nearest option
  when there is one). Before, both printed the whole command list with exit 0. The global options and, after the
  command, that command's own options (`ghostly help send --wait`) still show its help.
