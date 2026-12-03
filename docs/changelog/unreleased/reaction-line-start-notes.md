---
section: Fixed / Chat
---
- After a restart, and in every CLI command run without a daemon, taking back the reaction the chat list shows for a
  1:1 chat of up to 256 messages, or deleting its message, no longer reads the chat's history again to find the
  reaction before it. A longer chat still reads it whole then, so a newer reaction to an older message is the one
  shown.
