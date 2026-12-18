---
section: Fixed / Devices
---
- Companion sync keeps a sibling device's acknowledgements only for what this device sent, and at most as many chats
  as it can load again. A sibling that named many more chats could make the saved sync state too big to load, so
  companion sync stayed off with "failed safety check" until its file was removed and every device paired again.
