---
section: Fixed / CLI
---
- Every command through a running daemon no longer asks it for `status` first to check its release: the daemon now
  says its release when the command connects. That `status` built every chat's and group's view on the daemon's
  thread, about 11 ms per command at 500 chats and 38 ms at 2,000, and a `send` waited for it. A daemon of an earlier
  release is still asked `status`, and the warning about another release is the same.
