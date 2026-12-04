---
section: Fixed / CLI
---
- `ghostly status` and `ghostly daemon status` now say when this device's clock seems to be off, as the apps do in a
  chat's connection panel and in Settings, Network: a new `clockOffMs` field in the JSON answer (this clock minus what
  the relays and contacts say, positive when it is ahead), and a note on stderr with how far off it is and what to do.
  A daemon with a clock 30 minutes ahead could not get its chats live and never got its DHT texts, and nothing in the
  CLI said why.
