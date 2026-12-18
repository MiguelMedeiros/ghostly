---
section: Fixed / CLI
---
- `ghostly settings set irohRelays` and `settings set hyperdhtRelay` given a relay with a user and password in it (`https://user:secret@relay.example.org`) say "leave the user and password out of the address", as `settings set relays` does. Before, they said "not a relay address" and named the address without its user and password, which is an address they then take, so the one thing wrong with it went unsaid. The code (`bad_request`) and the exit code (1) are the same.
