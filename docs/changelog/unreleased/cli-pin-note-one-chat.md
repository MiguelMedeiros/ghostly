---
section: Fixed / CLI
---
- `ghostly pin` through a daemon reads its chat alone for the note it gives while the contact has not confirmed the pin yet (every pin, as a daemon does not wait by default), not every chat's view: about 30-80 ms of the daemon's thread per pin at 2,000 chats, now about a millisecond. The same for what `message delete --everyone --wait confirmed`, `send --wait` and `chat wait --until live` say when their wait runs out.
