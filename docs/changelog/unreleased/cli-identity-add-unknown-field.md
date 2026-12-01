---
section: Fixed / CLI
---
- `ghostly identity add` now refuses a `--field` (or a `--stdin` `name=value` line) that its signer does not take,
  with exit 2, naming the field and the signer's own fields and suggesting the nearest one: `--field nope=1` for
  ssh-keygen, which takes no field, or a misspelt `--field bunkr=…` for a NIP-46 signer was dropped without a word
  before. Scripts that passed such a field and relied on exit 0 now get the usage error; the daemon's `identity.add`
  refuses it the same way.
