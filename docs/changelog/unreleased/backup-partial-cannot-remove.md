---
section: Fixed / CLI
---
- `ghostly profile backup --out` into a folder others write to (`/tmp`) is written even when a half-written backup
  left there by another account's stopped backup cannot be removed. Before, every backup into that folder failed with
  no backup written, for as long as that file (or a folder under its name) stayed.
