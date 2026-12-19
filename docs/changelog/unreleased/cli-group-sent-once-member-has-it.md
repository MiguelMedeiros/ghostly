---
section: Fixed / CLI
---
- In a private group, `group send`, `file send`, `group edit`, `group rename` and the other writes that wait until a member took them (`--wait sent`, a one-shot's default) answer `sent: true` only once a member's app has the message. Before, they said so as soon as the connection took it, and a one-shot could exit before it arrived: the member never got it until the profile was online again.
