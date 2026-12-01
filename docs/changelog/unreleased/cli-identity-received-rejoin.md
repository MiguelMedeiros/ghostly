---
section: Fixed / CLI
---
- A contact's proof shared in a chat that was removed and joined again from the same invite is now an
  `identity.received` event with an id of its own. It had the id of the proof's first event before the removal, so a
  listener that drops ids it has seen missed it.
