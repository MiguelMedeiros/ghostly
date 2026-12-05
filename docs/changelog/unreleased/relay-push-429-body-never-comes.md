---
section: Fixed / Relays
---
- A Pkarr relay (or a proxy in front of it) that answers a push subscription with "too many requests" and then never sends the rest of that answer no longer stops new messages and status updates from being pushed from that relay until the network changes or the app restarts: the client waits for that answer no longer than for the connection itself, then asks again after the relay's retry delay. Chats kept working meanwhile, read more slowly.
