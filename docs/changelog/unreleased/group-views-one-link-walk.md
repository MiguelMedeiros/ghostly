---
section: Fixed / Groups
---
- When many groups change at once (messages arriving in several groups together, or their connections coming back after the network does), the app reads your chats once for their members' connections and wake-up tokens, not twice for each group: 5.3 ms to 3.9 ms per update with 32 groups and 2,000 chats.
