---
section: Fixed / CLI
---
- `ghostly app publish` with `--out` naming the same file as `--key` (also through a linked folder) is now refused as a usage error before anything is written. Before, a first publish made the publisher key there, then wrote the bundle over it and still said the key was written: the only key that signs the app's updates and revocations was lost.
