---
section: Fixed / CLI
---
- `call start` no longer places a call over the contact's own call, when theirs comes right after one they hung up
  as it rang and arrives while the first call gets ready (it loads the audio and connection code). Their call now
  rings here and `call start` answers `busy` with how to answer it. Before, the two calls crossed and both rang out
  unanswered.
