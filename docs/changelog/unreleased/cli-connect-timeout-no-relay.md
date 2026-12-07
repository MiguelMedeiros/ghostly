---
section: Fixed / CLI
---
- `ghostly chat connect` that times out while no Pkarr relay answers now says so ("no Pkarr relay answered
  (relay, …), so this chat's connection details could not go out"), and points at `ghostly status`, where each relay
  shows under `discovery.health`. Before, with every relay down, it said the chat "is still resuming after the
  daemon's start" or that "the contact did not answer", while `chat show` named the relays: a script waited again for
  a chat that could not come back until a relay answered.
