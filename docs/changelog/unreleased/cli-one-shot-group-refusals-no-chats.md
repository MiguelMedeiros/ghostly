---
section: Fixed / CLI
---
- A one-shot `ghostly group accept`, `decline`, `invite`, `remove` or `admin` with no daemon running now looks the
  group, the member and the chat it names up before any saved chat or group starts, and refuses at once one that is
  none, an accept of a group you are in, and an invitation over a chat nobody joined yet. Before, it started every
  chat and group first: with 12 chats and seven groups, 34 relay requests to be refused, and the next command waited
  behind them. A command that goes ahead starts the chats as before.
