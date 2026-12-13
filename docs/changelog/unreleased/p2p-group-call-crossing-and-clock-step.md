---
section: Fixed / Calls
release: 1.18
---
- In a group's call without a call node, a member that keeps its 8th place when two joins cross no longer drops out ten
  seconds later on an in-flight heartbeat from the 9th joiner that gave way, and call expiry and multi-tab slot timeouts
  keep their 30-second pace when the device clock is set back.
