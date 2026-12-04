---
section: Fixed / CLI
---
- CLI: `chat history`, `saved list` and the events' `message` give the line the app writes when it could not receive a contact's payment ("Could not receive 21 sats: ...") as `from: "system"` with its `notice` (the reason, and the amount when known), as the app draws it. Before, it read as the contact's message, with their name.
