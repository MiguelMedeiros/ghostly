---
section: Fixed / CLI
---
- `ghostly help app serve` and the CLI's README now say that only `chat` and `name` are granted with `--grant`, and
  that `internet` and `files` are never granted (no app's page runs on the CLI). Before, the help said every
  permission the app asks needs its `--grant`, though an app that asks for `chat` and `internet` serves with
  `--grant chat` alone, and the README named `internet` but left out `files`, refused the same way.
