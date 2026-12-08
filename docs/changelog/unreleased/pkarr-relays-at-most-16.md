---
section: Fixed / Relays
---
- Settings > Network says "Use at most 16 relays" under the relay list when you save more than 16 Pkarr relays, and keeps the list you had. Before, it saved them, and a profile on several devices then stopped copying its network settings to the other devices without a word, and adding a device failed. `ghostly settings set relays` (and the socket's `settings.set`) refuses the same (exit 1, `bad_request`, "relays: use at most 16 relays").
