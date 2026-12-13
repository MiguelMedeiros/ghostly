---
section: Fixed / CLI
release: 1.18
---
- `group remove`, `group admin`, `group rotate` and a private group's `group hub` from a member who is not the admin are now refused at once, code `refused`, exit 1, in words that say what only the admin does ("Only the admin can hand the admin role over"). Before, `group remove <group> <a name nobody has>` answered `not_found`, exit 3; `group admin <group> <name>` (and a name two members answer to) `bad_request`, exit 1, with `details.member`/`details.matches`, which a non-admin no longer gets; in a community a profile out of the group (removed, or the admin of a group that forked) got its reason as code `engine` and now gets it as `refused` (exit 1 both); in a private group that profile keeps code `refused` and now reads the group's own reason instead of "You are no longer in this group". The `--json` error shape is unchanged: `{"error": {"code", "message"}}`.
