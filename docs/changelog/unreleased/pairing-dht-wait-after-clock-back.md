---
section: Fixed / Chat
---
- New chats: when texts already go over the DHT and no live connection is being tried (the Desktop app before its
  native link is up, for one), the pairing steps give the chat back after their short wait even if the device clock is
  set back during it. Before, they stayed over the chat for as long as the clock went back.
