---
section: Fixed / CLI
---
- The CLI no longer waits forever on a contact's identity check or a held item's read when the server it asks
  replies with a status the CLI could not hold (205 with a body, 101, or 600 and above). The read is now refused at
  once. Before, it never settled (the identity check's own time limit did not end it), the daemon logged an uncaught
  error each time, and a command without a daemon could crash.
