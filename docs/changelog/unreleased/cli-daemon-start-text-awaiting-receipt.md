---
section: Fixed / CLI
---
- A CLI daemon that stopped while a text still waited for the contact's receipt no longer reads that chat's whole
  history at its next starts: the text, found still sent, is no longer written again as it was.
