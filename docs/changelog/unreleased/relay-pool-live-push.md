---
section: For developers / Relays
---
- Wire `RelayPushSubscriber` into `RelayTransport` (`RelayPool`) via `subscribeKey(key, onRecord)` and automatic `LinkSession` peer subscriptions so verified Pkarr updates arrive in milliseconds over live WebSocket/SSE streams, update the pool's packet cache and monotonic sequence watermarks immediately, and coalesce periodic HTTP polls to a 60-second safety-net cadence (`PUSH_SAFETY_POLL_MS`) with seamless fallback on standard `404`/`426` relays and mid-session disconnects.
