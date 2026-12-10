---
section: Fixed / CLI
---
- `ghostly app init` for a folder whose name starts with `=` (`=app`) or holds a `~` (`~bob/app`) now quotes it in the
  next command it says (`ghostly app publish '=app' --key …`), as every other hint of the CLI does. Before, it was
  left bare: zsh, macOS's default shell, read `=app` as the path of a command named `app` (`app not found`; `=ls` is
  `/bin/ls`) and `~bob/app` as a folder in bob's home.
