---
section: Fixed / CLI
---
- `ghostly companion on --role` on a running daemon keeps its open companion links applying what siblings send. Before, a role change left those links feeding a copy the daemon no longer read, so a sibling's later changes (a new nick, a message) never showed on that device until it restarted, while `ghostly companion sync` still said synced.
