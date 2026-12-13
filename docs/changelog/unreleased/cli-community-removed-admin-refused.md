---
section: Fixed / CLI
release: 1.18
---
- CLI: in a community you were removed from, left, or were counted out of (two members let people in at the same moment and yours did not count), `ghostly group invite`, `group remove`, `group admin`, `group hub`, `group rename`, `group rotate`, `group picture`, `group link` and `group call` answer `refused` with the group's reason, as `group send` does. Before, most of them answered `engine`, which a bot may retry, and a profile counted out was not told why. The exit code stays 1 and the `--json` answer keeps its shape (`{"error": {"code", "message"}}`): only `error.code` changes, from `engine` to `refused`. `group link` from a counted-out profile no longer prints the link it last held (exit 0): it is `refused` (exit 1), as for a removed one. A removal the profile learns while the command is on its way is `refused` too.
