---
section: Fixed / CLI
---
- `ghostly identity list`, `identity remove` and `identity share` read your own proofs without building the view of
  every chat and group first: at 2,000 chats a read costs the daemon 0.4 ms instead of 32 ms. `identity share` named by
  the chat's id builds that chat alone.
