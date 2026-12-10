---
section: Fixed / CLI
release: 1.18
---
- CLI: a `group rename` with no daemon running waits until a member's edge took the new name, as `group react` does, and answers `sent` and `edges` in a private group (`--wait none|sent`, `--timeout s`; a daemon answers at once). Before, it answered the new name at once, exit 0, and left before any edge was open: a member online kept the old name until this profile next opened the group. A timeout (exit 4, `timeout`) says the name is kept and goes when the group next opens. A rename to the name the group has already answers at once with `unchanged: true` (`sent: false`, `edges: 0`); a private group with nobody else in it answers at once with `sent: false`.
