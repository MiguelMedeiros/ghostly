---
section: Fixed / CLI
---
- `ghostly chat forward`, `chat pay-request`, `payment check` and `payment reclaim` with the chats, groups and payment
  named by their ids (as a bot names them from its events) now read only those, through a daemon too, instead of
  building every chat's and group's view: once per call, and once more per chat forwarded to (five times to forward
  to four chats), each 30 to 80 ms with 2,000 chats. Chats and groups named otherwise are looked up once for the
  whole call. What they answer and refuse is the same.
