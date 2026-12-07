---
section: Fixed / CLI
---
- A one-shot `ghostly events` (no daemon running) no longer reads every chat's whole history before it answers: it
  reads the event journal only. With 500 chats and 50,000 messages it took 0.6 to 1.1 s and about 213 MB instead of
  0.42 s and 180 MB.
