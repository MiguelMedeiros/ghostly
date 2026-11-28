---
section: Fixed / CLI
---
- `ghostly file save`, `file wait` and `file accept|decline|cancel|pause|resume|request|resend` read the file's own transfer and find its chat or group by the file's id, not by building every chat's and group's view: on a daemon with 2,000 chats each build held the daemon's thread 30-80 ms, and these commands built it 1 to 4 times per call (a bot's offer, accept and save of one file: 3 to 5 times).
