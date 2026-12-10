---
section: Fixed / CLI
---
- CLI: `forward` refuses the line the app writes when it could not receive a contact's payment ("Could not receive 21 sats: ...") and a 1:1 chat's joined line, as the app's Forward does; a group message in those words still forwards. Before, the CLI sent that line on as a new message of yours.
