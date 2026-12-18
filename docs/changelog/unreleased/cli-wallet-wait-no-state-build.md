---
section: Fixed / Everywhere
---
- CLI: a wallet command run without a daemon, while a Fedimint federation is still opening, waits for it reading the wallets alone, instead of building a view of every chat and group 8 times a second for up to 30 s (about 38 ms each at 2,000 chats). `group history` on a page with a group payment, and `group auto` with 32 invitations waiting, no longer build that view either.
