---
section: Fixed / CLI
---
- A one-shot `ghostly group join <link>` (no daemon running) gets into the group again in a profile with many saved
  chats and groups, and `ghostly group create` returns at once: both now leave the saved chats and the other groups
  unstarted, as `invite create` and `invite join` do. Before, each started every one of them first, which spent the
  relays' budget: the join's knock waited behind it and left `joined: false`, and with 500 chats `group create` took
  up to 3.5 s instead of about half a second.
