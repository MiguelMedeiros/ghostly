---
section: Fixed / Chat
---
- Reacting in a chat no longer reads the chat's whole history for your last reaction number the first time in each run of the app or the CLI: the chat keeps that number now. A one-shot `ghostly react` in a chat of 100,000 messages took 1.2 to 1.5 s and 364 MB, and a running app or daemon kept about 200 MB more after its first reaction there. A chat from an older version is read once, then keeps it. Groups still read their history once per run.
