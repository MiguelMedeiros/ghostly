---
section: Fixed / Wallets
---
- In the Desktop app, escrow lists without a chat, the escrow marketplace list, and an escrow id the profile does not
  hold no longer read every chat and group whole: the message store keeps a list of the messages that carry an escrow
  or marketplace block and reads only those (4 ms instead of about 650 ms at 50,000 messages, debug build).
