---
section: For developers / Relays
---
- Keep exponential reconnect backoff on Pkarr push streams (`RelayPushSubscriber`) until a WebSocket or SSE connection stays open for `PUSH_HEALTHY_SESSION_MS` (30s), preventing rapid half-second redial loops when a relay or proxy drops connections shortly after handshake.
