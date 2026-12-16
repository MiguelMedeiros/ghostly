---
section: Fixed / Everywhere
---
- CLI: `ghostly help engine --list --verbose` shows engine's help instead of refusing `--list` as an unknown option, and `ghostly help <command> --profile=` or `--home=` with nothing after the `=` is refused as the command itself refuses it, instead of answering the help.
