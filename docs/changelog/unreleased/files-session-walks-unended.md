---
section: Fixed / Chat
---
- A chat's connection opening or closing (a switch of path mid-transfer, a reconnect) no longer goes over every file the chat ever had: only the files still under way. In a chat with 100,000 files behind it, each switch held the app for about 120 ms while a file was moving; it now costs the same as in a new chat.
