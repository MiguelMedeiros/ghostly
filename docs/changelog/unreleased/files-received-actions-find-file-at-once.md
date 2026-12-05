---
section: Fixed / Chat
---
- A chat with many files received no longer slows each action on one of them: accepting, declining, pausing, resuming,
  cancelling or asking again for a file, and each file message deleted (here, or for everyone by the contact), now find
  the file at once instead of going through every file the chat ever received (about 9 ms each at 100,000 files, so
  9 s for a contact deleting 1,000 file messages for everyone).
