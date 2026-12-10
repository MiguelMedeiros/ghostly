---
section: Fixed / CLI
---
- `ghostly app publish` with a bundle already at `--out` and a `ghostly-app.json` that has no `name` (or a name that
  is not text) now says the name is missing or not valid (`details.reason` `missing-key` or `bad-field`, detail
  `name`). Before, it was refused as another app (`other-app`): "is the app "chess", not undefined: name another
  --out for another app". A `name` that is there and differs from the bundle's is still `other-app`.
- `ghostly app init` for a folder whose name starts with `-` (`ghostly app init -- -myapp`) now says the next command
  as `ghostly app publish ./-myapp --key …`, which runs. Before, it said `ghostly app publish -myapp`, refused as
  `Unknown option -myapp`.
- `ghostly help app revoke` now says the revocation is added to the `ghostly-revoke.json` beside the bundle
  (`<dir>/app.ghostlyapp`, or `--bundle`), where it is written, not to `<dir>/ghostly-revoke.json`.
