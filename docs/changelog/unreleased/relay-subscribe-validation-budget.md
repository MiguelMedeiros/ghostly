---
section: For developers / Relays
---
- Bound per-connection invalid packet counts and signature verification rates in `RelayPushSubscriber` (`MAX_INVALID_FRAMES_PER_CONN`, `PUSH_VERIFY_BURST_PER_CONN`, `PUSH_VERIFY_RATE_PER_SEC`), closing misbehaving WebSocket or SSE push streams and applying exponential reconnect backoff while preserving full 256-key initial snapshot bursts.
