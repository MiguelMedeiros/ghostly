---
section: Fixed / CLI
---
- One-shot `ghostly group leave <group> --yes` and `ghostly group link <group>` (with `--off` or `--reset` too) no longer start every saved chat and every other group's members first, only the group they name, as `group forget` does: with 12 chats and seven groups each asked the relays about 33 addresses, a refusal (an unknown group, a leave without `--yes`) too, and now none. The leave to the admin's chat still goes on that chat's next connection.
