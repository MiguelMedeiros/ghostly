---
section: Fixed / CLI
---
- `ghostly call hangup <chat>` with no daemon running starts only that chat to look for its call, not every saved chat
  and group. With 1,000 saved chats it took 4.1 s, 5.2 s of CPU and 29 relay requests to say "No call in chat";
  it now takes 0.9 s and 5 requests, as `ghostly status` does. The answer and the exit code are unchanged.
