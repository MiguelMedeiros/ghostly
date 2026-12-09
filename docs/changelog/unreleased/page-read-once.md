---
section: Fixed / Chat
---
- The web app and the browser extension read a long chat's history from their storage half as often when they go through it a page at a time: each page read from a message read the storage twice. A start with three chats of 5,000 messages read 36,800 rows instead of 51,800, and the first start after an update 51,200 instead of 80,000.
