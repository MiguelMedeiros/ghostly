---
section: Fixed / CLI
---
- `ghostly file cancel`, `file pause`, `file resume` and `file resend` of a file sent while the contact was away (it
  waits for them, as `file list` says) now refuse it in plain words and name the `ghostly message delete <chat>
  <message>` that cancels it, as the app's Cancel sending does. Before, cancel and pause answered "No such file
  transfer" and resend "it arrived whole", and the file still went once the contact was back.
