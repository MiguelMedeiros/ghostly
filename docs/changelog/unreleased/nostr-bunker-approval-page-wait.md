---
section: Fixed / Identities
---
- CLI: `ghostly identity add nostr --signer nip46 --timeout <seconds>` waits the whole time you give it when your remote signer has you approve on its web page. Past 5 minutes it ended with a raw `nostr-tools/nip46: timeout` error instead.
