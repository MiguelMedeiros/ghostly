---
section: Fixed / CLI
---
- `ghostly invite join` run without a daemon waits for the inviter again before it leaves. It answered `"paired":true` about a second after it started, even when the inviter was offline, and left before the inviter had read its request to join. The inviter's app then never saw the join: its chat kept waiting, and a message sent from it said that nobody had joined yet. Now the command waits up to 60 s for the inviter's answer, as the docs say. If the inviter does not answer, it says `"paired":false` and what to do next.
