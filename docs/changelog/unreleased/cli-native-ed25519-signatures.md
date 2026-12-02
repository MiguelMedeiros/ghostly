---
section: Fixed / CLI
---
- `ghostly daemon` and every command run without a daemon start faster on a profile with many chats. Each start signs two things for every chat again (its capability record and its DHT envelope), and these signatures now use Node's own Ed25519 code instead of the slower JavaScript code. They are the same signatures. With 300 chats, a start takes about 0.3 to 0.4 s less (from about 1.5 s to 1.1 to 1.3 s).
