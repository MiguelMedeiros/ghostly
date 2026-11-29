---
section: For developers / Relays
---
- Bound per-connection inbound push stream throughput in `RelayPushSubscriber` (`PUSH_MAX_INBOUND_BURST_BYTES`, `PUSH_MAX_INBOUND_BYTES_PER_SEC`), close immediately on oversized WebSocket messages (`> PUSH_MAX_FRAME_BYTES`), and fall back to SSE for the capability TTL after two WebSocket budget trips (`PUSH_WS_BUDGET_TRIPS_BEFORE_SSE`).
