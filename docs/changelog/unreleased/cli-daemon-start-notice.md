---
section: Fixed / CLI
---
- `ghostly daemon --detach`, `ghostly daemon restart` and `ghostly daemon stop`, while the daemon starts, now say on a
  terminal, after a second, that the daemon (with its process id) is starting, what they wait for, how long at most,
  and that Ctrl-C stops the wait but not the start. A profile with many chats takes seconds to start (12-14 s at 2,000
  chats), and these commands printed nothing for all of it. Output to a pipe and the JSON answers are unchanged.
