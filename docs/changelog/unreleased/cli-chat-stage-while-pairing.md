---
section: Fixed / CLI
release: 1.15
---
- `ghostly chat show` and `chat list` give a chat's `stage` only while its first pairing is under way, and null once it is over. Before, a chat paired by this daemon kept `stage: "live"` after its contact went away (`live: false`, `pairing: "connecting"`), while the same chat on a daemon restarted since said `stage: null`. `live` and `pairing` say the connection now; `chat show`'s `progress`, the `chat.pairing` events and the `invite join` answer (`stage: "live"` once paired) are as before.
