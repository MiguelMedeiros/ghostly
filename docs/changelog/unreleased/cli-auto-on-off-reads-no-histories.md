---
section: Fixed / CLI
---
- A one-shot `ghostly call auto on|off` or `ghostly group auto on|off` (with or without `--from <chat>`) with no daemon
  running reads no 1:1 chat's history when it starts, as `call auto` and `group auto` with no `on` or `off` already
  did. Each only writes a setting kept in the profile, and `--from` still finds the chats it names, but each read every
  chat's history first: with 50,000 messages in 10 chats, each took 0.38 s and 185 MB instead of 0.28 s and 156 MB.
