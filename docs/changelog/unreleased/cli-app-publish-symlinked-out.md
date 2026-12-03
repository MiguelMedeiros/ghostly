---
section: Fixed / CLI
---
- `ghostly app publish` no longer puts the previous bundle inside the new one when the app's folder is named through a
  symlink and `--out` (a file inside it) by its real path, or the other way round: each publish grew by the last bundle.
