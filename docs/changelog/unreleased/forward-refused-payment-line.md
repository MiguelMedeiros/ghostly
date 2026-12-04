---
section: Fixed / CLI
---
- CLI: `forward` refuses the line the app writes when it could not receive a contact's payment ("Could not receive 21 sats: ...") and a chat's joined line, as the app's Forward does. Before, the CLI sent that line on as a new message of yours.
