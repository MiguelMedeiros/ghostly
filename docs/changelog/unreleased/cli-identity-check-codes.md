---
section: Fixed / CLI
---
- `identity complete` and `identity recheck` answer a check that could not run (GitHub, a DNS resolver or a server not
  answering, or no network) with code `unavailable`, try again later, and `identity complete` answers a record that is
  not published yet, or a profile that holds as many proofs as it can, with `refused` (the latter with how to make
  room). Before, each answered `engine`, which a script reads as Ghostly failing. The exit status stays 1.
- The `identity add` line that `identity share` of an expired Nostr proof names now runs: it gives the remote signer
  and its connection link on stdin (`--signer nip46 --stdin`, a `bunker=...` line), as `identity add` asks for it.
