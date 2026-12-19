---
section: Fixed / CLI
---
- A one-shot `ghostly profile picture <jpeg>` with no daemon running now checks the file before any saved chat or
  group starts, and refuses at once one that is not a JPEG, too large, or whose metadata cannot be removed. Before,
  it started every chat and group first, only to refuse the file in the same words. A picture that is sent starts the
  chats as before.
