---
section: Fixed / CLI
---
- A refused `ghostly companion on` changes nothing. A line that mixed `--revoke Laptop` with a `--device` the command refused (a malformed key, this profile's own key, one device too many) still revoked Laptop: `companion status` kept listing it, `companion sync Laptop` said it had been revoked, and the next save wrote it so. Likewise, a refused line that enrolled a revoked device again took it off the revoked list.
