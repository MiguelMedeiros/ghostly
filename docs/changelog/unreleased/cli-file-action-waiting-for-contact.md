---
section: Fixed / CLI
---
- `ghostly file cancel`, `file pause`, `file resume` and `file resend` of a file sent while the contact was away (it
  waits for them, as `file list` says) now refuse it in plain words and name the `ghostly message delete <chat>
  <message>` that cancels it, as the app's Cancel sending does. Before, cancel and pause answered "No such file
  transfer" and resend "it arrived whole", and the file still went once the contact was back. For scripts: `file
  cancel`, `file pause` and `file resume` of such a file now fail with code `refused` instead of `engine` (exit 1
  either way); `file resend` was `refused` already and only its message changes; all four carry `details: { reason:
  "waiting", chat, messageId }` (`messageId` absent when its message is not found).
