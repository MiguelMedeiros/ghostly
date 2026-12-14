---
section: Fixed / CLI
---
- A one-shot `ghostly react` or `ghostly pin` (with no daemon running) that names the message by the id an agent turn
  gave it (`t_…`, from `listen --turns`) now starts the chat and is confirmed in about a second. Before, the chat was
  only read, never connected, and the command waited out its 30 s and failed with a timeout (exit 4), while the same
  command through a daemon worked.
