---
section: For developers / Relays
---
- Add `RelayPushSubscriber` in `@ghostly/core` to multiplex watched z-base-32 Pkarr keys over persistent `GET <relay>/subscribe` WebSocket streams with automatic SSE fallback, per-packet Ed25519 and monotonic `seq` verification, and 1-hour negative capability caching on standard relays.
