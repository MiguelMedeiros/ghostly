---
section: Fixed / CLI
---
- A CLI companion that restarts (or runs a one-shot command) no longer writes its own older nick, profile settings or chat names back over a newer change made on a sibling device. Before, each start sent them again as the newest, so a nick changed in the app went back to the old one on every device. A change made on the CLI itself still goes out as before.
