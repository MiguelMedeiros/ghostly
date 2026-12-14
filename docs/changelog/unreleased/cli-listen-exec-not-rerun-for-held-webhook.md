---
section: Fixed / CLI
---
- `ghostly listen --exec <cmd> --webhook <url> --cursor <file>` no longer runs the command again on the same event at every restart while the webhook is down. A stop while the webhook holds an event whose command already ran now says so on stderr and keeps that in `<file>.exec`, next to the cursor. The next start posts the event without running the command on it again, and stderr says that too. The cursor file itself is unchanged: an older ghostly still reads it, and only runs that one command again. Without `--cursor`, the stop says the event is not handed again and gives the `--since` that hands it again.
