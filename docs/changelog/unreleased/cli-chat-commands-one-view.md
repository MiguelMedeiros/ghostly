---
section: Fixed / CLI
---
- `ghostly chat rename`, `chat transport`, `chat connect`, `chat disconnect` (with `--hold` too), `chat verify`, `chat
  wait`, `chat request`, `chat accept` and `payment list --chat` on a chat named by its id, through a daemon, read that
  chat's view and the payments alone, not every chat's and group's view: they built it once or twice per command,
  about 30-80 ms of the daemon's thread each at 2,000 chats, now well under a millisecond. Their answers are the same.
