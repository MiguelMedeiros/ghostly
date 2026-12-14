---
section: Fixed / Relays
---
- A self-hosted Pkarr relay holds up its other work far less when its clients reconnect at once (after a restart of the proxy in front of it or a network change): the records it sends a WebSocket client that subscribes now reach the client's connection in a few writes instead of one write per record (SSE clients already got them that way). With 1,024 clients of 256 keys each (its default limits) reconnecting together, the longest wait of a health check went from 1.1-1.7 s to 0.5-0.6 s, and every client had its records after 1.4-2.0 s instead of 2.8-2.9 s. Clients get the same bytes as before.
