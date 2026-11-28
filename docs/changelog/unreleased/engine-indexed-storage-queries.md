---
section: Fixed / Chat
---
- Long chats and groups open, search and update without reading their whole message history into memory. Startup reads only a bounded recent window and indexed records for files, payments, edits and message frames, and runtime lookups by payment, file, wire id, reply target and search use secondary indexes instead of scanning every older message.
