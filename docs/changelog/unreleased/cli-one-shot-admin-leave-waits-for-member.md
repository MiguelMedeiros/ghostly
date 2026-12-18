---
section: Fixed / CLI
---
- `ghostly group leave <group> --yes` and `ghostly group forget <group> --yes` by a private group's admin, with no
  daemon running, hand the role to a member who is online and leave. They were refused every time as "nobody else is
  online to take over", with members online: the command asked before any member's connection was up. It now waits up
  to 30 s for one, as `group accept` and `group invite` do; when none comes it says a command without a daemon has no
  connection yet, and names `ghostly daemon --detach` and `ghostly group admin`. The answer and the exit codes are
  unchanged.
