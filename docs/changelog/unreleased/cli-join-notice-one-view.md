---
section: Fixed / CLI
---
- A daemon no longer builds every chat's and group's view each time a chat goes live while its "joined" line has not been said (a chat with no name yet, or whose contact's joined notice never came): it reads that chat's view alone. Each such chat cost about 30-80 ms of the daemon's thread at 2,000 chats at every reconnect, and every chat once at a daemon's start; now well under a millisecond. The line is said as before, once per chat.
