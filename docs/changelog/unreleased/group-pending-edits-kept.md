---
section: Fixed / Groups
---
- Editing or deleting for everyone a message of yours in a private group no longer reads the group's whole history the first time in each run of the app or the CLI, only to find your edits not said to the group yet: the group keeps them now, as a 1:1 chat does. Each one-shot `ghostly group edit`, `message delete --everyone` in a group, and `task update` or `routine update` of a card in a group is a new run, and paid that read every time (the same read `group react` paid: 0.13 s and 25 MB more in a group of 20,000 messages, 0.38 s and 67 MB at 50,000). A group from an older version, or one an older version wrote since, is read once, then keeps them. Communities read as before.
