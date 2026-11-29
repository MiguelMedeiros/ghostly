---
section: Fixed / Chat
---
- When a chat closes or its connection drops while a text still waits for your contact's receipt, the app reads only the texts still waiting, not the chat's whole history. In a CLI chat of 100,000 messages, a one-shot `ghostly send` took 2.1-2.6 s to finish and now takes about 0.7 s.
