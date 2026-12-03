---
section: Fixed / CLI
---
- `ghostly file list` and `ghostly chat typing` on a chat named by its id (or a group as `group:<id>`) read that chat alone, not every chat's view: on a daemon with 2,000 chats, `file list` took ~140 ms of the daemon's thread per call and `chat typing` ~70 ms; both now take about a millisecond. Commands that take a chat or a group (reactions, buttons, status cards, escrow `--chat`) find a group named `group:<id>` the same way.
