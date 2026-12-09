---
section: Fixed / CLI
---
- `ghostly message delete <chat> <message>` run without a daemon now answers once the message is gone. Deleting a file that waited for a contact who was away answered `deleted`, but the message stayed in the chat, and when the contact came back its offer went: they got a file that never arrived. This is the command `file cancel` names for such a file. Through a daemon it answers at once, as before.
