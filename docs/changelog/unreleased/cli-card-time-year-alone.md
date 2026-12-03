---
section: Fixed / CLI
---
- `ghostly routine send|update --next`, `ghostly usage send --resets` and `--also …@<time>` with a year alone
  (`2027`) or a date without its dashes (`20261225`) are now refused as a usage error (exit 2) that names the forms a
  time takes. Before, they were read as milliseconds and the card went out dated January 1970. `ghostly status set
  --until 2027` now names those forms too, not "a time to come".
