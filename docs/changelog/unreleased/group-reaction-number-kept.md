---
section: Fixed / Groups
---
- Reacting in a group no longer reads the group's whole history for your last reaction number the first time in each run of the app or the CLI: the group keeps that number now, as a 1:1 chat does. Each one-shot `ghostly group react` is a new run: in a group of 20,000 messages it read them all, 0.13 s and 25 MB more, and 0.38 s and 67 MB at 50,000; a running app or daemon paid it once after each start. A group from an older version is read once, then keeps it.
