---
section: For users / Chat
release: 1.15
---
- Desktop stores each profile's chat and group messages in a native SQLite database with trigram FTS5 search (`messages/<space>/messages.sqlite`), migrating existing WebView IndexedDB message histories automatically on first launch and keeping full backup, restore, handoff, and wipe support.
