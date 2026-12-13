---
section: Fixed / CLI
---
- `ghostly file cancel`, `file pause`, `file resume` and `file resend` of a file your storage is still taking for a
  contact who is away now refuse it in plain words and name the `ghostly message delete <chat> <message>` that
  cancels it, as for a file that waits for the contact. Before, they answered "No such file transfer". For scripts:
  they fail with code `refused` instead of `engine` (exit 1 either way), with `details: { reason: "held", chat,
  messageId }`.
