---
section: Fixed / CLI
---
- A one-shot `ghostly escrow release`, `refund`, `cancel`, `dispute`, `fund`, `arbitrate` or `sweep` with no daemon
  running now looks the escrow up before any saved chat or group starts, and refuses an id it does not hold at once.
  Before, it started every chat first: a mistyped id took 1.5 s and 31 relay requests with 500 chats, and the next
  command waited behind those requests. A found escrow starts the chats as before; one given `--chat` starts that
  chat only, as before.
