---
section: Fixed / Web
---
- On the web and in the browser extension, the escrow list without a chat, the marketplace list and an escrow id the
  profile does not hold no longer read every chat and group whole: Ghostly keeps a list of the messages that carry an
  escrow or marketplace block and reads only those (about 6 ms instead of 85 ms at 50,000 messages). The list is built
  once from the messages after the update, and again after a restore.
