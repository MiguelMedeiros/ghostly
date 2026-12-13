---
section: Fixed / CLI
---
- `ghostly chat connect` that times out while no Pkarr relay answers now says so ("no Pkarr relay answered
  (relay, …), so this chat's connection details could not go out"), and points at a daemon's `ghostly status`, where
  each relay shows under `discovery.health` (without a daemon it says to run one first: a one-shot's status asks no
  relay). Before, with every relay down, it said the chat "is still resuming after the
  daemon's start" or that "the contact did not answer", while `chat show` named the relays: a script waited again for
  a chat that could not come back until a relay answered.
