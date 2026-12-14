---
section: For users / CLI
---
- An encrypted profile's passphrase can now come from `--passphrase-file` (a file, or `/dev/fd/<n>`) on `ghostly daemon` and `daemon restart`, or from a prompt on a terminal, besides `GHOSTLY_PROFILE_PASSPHRASE`. With none of them the command stops with a usage error (exit 2) before anything opens; before, it failed later as `refused` ("This profile is locked"). `daemon --detach` and `daemon restart` check the passphrase first, so a wrong or missing one leaves a running daemon as it is. After three wrong passphrases in a row, each next try waits longer (1 s up to 5 min). `ghostly profile passphrase` changes it. A profile that is not encrypted works as before.
