---
section: Fixed / CLI
---
- `ghostly listen --from <contact key>` no longer drops an allowed contact's event when looking up which contact a chat belongs to fails (the daemon restarting or busy). The event is held, with the cursor before it and later events waiting behind it, and the lookup is tried again, waiting up to a minute between tries, until it answers. stderr says once that it is holding the event. Only a chat that has no contact key, or is gone, is still dropped.
