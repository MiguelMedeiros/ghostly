---
section: Fixed / Groups
---
- Changing or taking back your reaction in a private group no longer reads the group's whole history in each run of the app or the CLI: the group now keeps when you joined it under your current member key, which tells a reaction from before you were removed and invited back (still refused). Each one-shot `ghostly group react` is a new run, a take-back with `--remove` too: in a group of 20,000 messages it read them all, 0.13 s and 25 MB more, and 0.38 s and 67 MB at 50,000. A group from an older version is read once, then keeps it; joining or being invited back sets it at once.
