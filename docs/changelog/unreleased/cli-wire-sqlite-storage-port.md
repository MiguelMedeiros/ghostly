---
section: For developers / CLI
release: 1.15
---
- Wire the native `node:sqlite` and trigram FTS5 `SqliteStoragePort` (`db/messages.sqlite`) into the CLI runtime, migrating existing `snapshot.bin`, `rows.db`, and `journal.bin` message histories automatically on first open and stopping `STORES.messages` mirroring in `fake-indexeddb`, while keeping full message backup and restore fidelity and falling back cleanly when `node:sqlite` is unavailable.
