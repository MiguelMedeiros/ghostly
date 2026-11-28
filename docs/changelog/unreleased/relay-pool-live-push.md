---
section: For developers / Relays
---
- Wire `RelayPushSubscriber` into `RelayTransport` (`RelayPool`) and CLI `RelaysAndDht` via `subscribeKey(key, onRecord)` and automatic `LinkSession` peer subscriptions so verified Pkarr updates arrive in milliseconds over live WebSocket/SSE streams, update the pool's packet cache and monotonic sequence watermarks immediately, coalesce periodic HTTP polls per push-covered relay to a 60-second safety-net cadence (`PUSH_SAFETY_POLL_MS`) while keeping normal poll pace on non-push relays, and resume HTTP polling immediately on mid-session disconnects.
