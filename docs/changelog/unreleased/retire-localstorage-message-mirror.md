---
section: Fixed / Chat
---
- On the web, in the extension and in the desktop app, 1:1 chats no longer mirror their last 200 engine messages into `localStorage` on every message, edit, reaction and delivery update, and previously mirrored engine messages are cleared once the peer loads the chat's history from its database while call lines and pre-engine messages remain intact. This stops synchronous JSON serialization stalls on busy chats and frees megabytes of `localStorage` quota so chat history can no longer fill page storage.
