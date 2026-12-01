---
section: Fixed / CLI
---
- A contact's proof that left a chat's list and is shared again after the daemon restarted is now an
  `identity.status` event with an id of its own, as it already was within one run. It came as `identity.received`
  with the id of the proof's first event, so a listener that drops ids it has seen missed it. Replays keep each event's
  id. The daemon remembers the proofs in the list and the last 16 to leave it (with any that left in the same moment
  as the 16th), so a contact sharing proof after proof no longer grows its database for good, and a chat removed
  forgets what it remembered of it.
