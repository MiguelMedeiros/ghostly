---
section: Fixed / Chat
---
- On a network that blocks a relay's WebSocket connection, starting many chats one after another no longer gets the relay's live updates refused for a minute: the connection that replaces it opens at most once every 5 seconds with every new chat in it, not once per chat.
