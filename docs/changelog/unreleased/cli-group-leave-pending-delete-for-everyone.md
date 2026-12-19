---
section: Fixed / CLI
---
- `ghostly group leave` and `ghostly group forget` (and `ghostly engine leaveGroup` / `forgetGroup`) are refused while a message you deleted for everyone has not reached the members yet: they answer `confirm` (exit 5) with the message ids, as `chat remove` already does for a chat. Before, leaving or forgetting the group then dropped that delete with the group, and the members kept the message. Keep the profile online until the delete goes, or pass `--force` to go on anyway; a group you were removed from, or one with nobody else in it, is not held up.
