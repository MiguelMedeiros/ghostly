---
section: Fixed / CLI
---
- One-shot `ghostly group forget <group> --yes` no longer starts every saved chat and every other group's members first, only the group it forgets: with 500 chats and 50,000 messages it took 1.43-3.31 s and 266-282 MB, and with 12 chats and seven groups it now asks the relays about 2 addresses instead of 33. What a chat says for the group (a decline, the leave to the admin's chat) still goes on that chat's next connection.
