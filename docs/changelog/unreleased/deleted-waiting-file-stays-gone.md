---
section: Fixed / Files
---
- A file sent to an away contact and then deleted (Cancel sending, Delete, Delete for everyone, or `ghostly message delete` through a running daemon) no longer comes back as waiting, nor goes to the contact once they are back, when the app or the daemon is closed, stopped or killed within seconds of the delete. Its message and file are gone before the DHT floor is told, and the next start withdraws an offer that was still being taken back.
