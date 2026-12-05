---
section: Fixed / CLI
---
- One-shot `ghostly identity add` and `ghostly identity complete` no longer start every saved chat and group on the relays: with four chats and a group saved, each spent 22 relay requests even to refuse an app-only or unknown signer, a missing or malformed bunker link, a bad subject, a two-step proof, or a draft only the daemon keeps.
