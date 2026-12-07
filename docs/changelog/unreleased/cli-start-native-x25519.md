---
section: Fixed / CLI
---
- `ghostly daemon` and every command run without a daemon start faster on a profile with many chats. At its first DHT mailbox read, each chat computes the secret it shares with its contact, and this now uses Node's own X25519 code instead of the slower JavaScript code, once per chat instead of twice. It is the same secret. Each chat saves about 0.6 to 0.8 ms: with 2,000 chats, a start takes about 1.2 to 1.5 s less.
