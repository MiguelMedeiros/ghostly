---
section: Fixed / CLI
---
- `ghostly chat transport iroh` (or `hyperdht`) on a chat held with `chat disconnect --hold` now ends the hold when it is refused because that transport could not start, as the chat is already back on its live link. `chat show` kept saying the chat was held, with DHT-only notices, until the hold's time ran out. A choice refused while the chat is still on DHT only keeps the hold.
