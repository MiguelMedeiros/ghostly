---
section: For developers / CLI
release: 1.15
---
- Add a native `node:sqlite` and trigram FTS5 message and index store (`messageStoreSqlite`) implementing the `StoragePort` message contract for CLI profiles, with cursor pagination, secondary indexes, bounded summary reads, a non-destructive legacy store migration helper, and an optional sealed mode that encrypts row payloads and summary labels with AES-256-GCM and blinds string lookup columns with HMAC-SHA256 while keeping numeric timestamps, delivery flags, and summary counts unencrypted for indexed reads.
