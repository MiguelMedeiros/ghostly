---
section: Fixed / Everywhere
---
- CLI: `ghostly chat wait <chat> --until live` right after a daemon restart brings that chat forward when it is still waiting its turn to reconnect, as sending to it does. With more than ten chats coming back, it could time out while the chat waited behind the others, and `ghostly call start` tells you to run exactly that wait.
