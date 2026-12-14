---
section: Fixed / Devices
---
- With Companion sync on, a message saves only its own chat's part of the sync state instead of the whole state of every chat: with 50,000 synced messages across 20 chats, each message wrote about 20 MB to the browser's storage, and now writes about 2 MB.
