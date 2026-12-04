---
section: Fixed / CLI
---
- A `send --wait sent|delivered` (and `forward`, `button press`, `task send` waits) that times out on a message that
  is still waiting now says why it waits, as `chat history` shows it: "No relay took it, so it has not left this
  device" while every Pkarr relay is out of reach, or "Waits for the messages before it to go". Before, it said only
  that the message "still goes by itself", which reads like a slow network, so a bot waited again instead of checking
  its relays. The JSON fields are unchanged.
