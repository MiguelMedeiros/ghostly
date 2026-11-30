---
section: Fixed / Relays
---
- A self-hosted Pkarr relay no longer keeps holding keys for a WebSocket it has already closed (left idle with no keys, or let go to make room for another address) when that socket's subscribe arrives just after: the keys counted against the address until the relay restarted, so its clients were refused with "At most 512 keys per address". With 1,024 clients subscribing at once after a restart, 17 of them could never subscribe again.
