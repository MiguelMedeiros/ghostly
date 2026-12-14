---
section: Fixed / CLI
---
- `ghostly engine deleteMessage` run without a daemon now answers once the message is gone, as `ghostly message delete` does. Deleting a file that waited for a contact who was away answered at once, but the message and the file stayed in the profile, and when the contact came back its offer went again. Through a daemon it answers at once, as before.
