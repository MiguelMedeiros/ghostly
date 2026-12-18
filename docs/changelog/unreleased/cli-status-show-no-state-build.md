---
section: Fixed / Everywhere
---
- CLI: `ghostly status show` reads whether the profile is online from its settings alone, instead of building a view of every chat and group on the daemon's thread first (about 38 ms at 2,000 chats).
