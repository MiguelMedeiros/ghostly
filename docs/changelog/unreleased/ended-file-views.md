---
section: Fixed / Chat
---
- A file that ended failed, declined or cancelled in a chat no longer slows the app down for good. Every such file a
  profile ever had went into each update the app's screen got, many times a second while a file moved: 5,000 of them
  made each update 641 KB and took 13.6 ms to copy into an extension tab. Its bubble now reads how it ended from the
  file's own record and looks as before (Send again on a failed file you sent, the note on a declined or cancelled
  one), and the CLI's `file` commands and events answer as before.
