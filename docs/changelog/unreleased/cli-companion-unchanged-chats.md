---
section: Fixed / CLI
---
- With companion sync on, the CLI daemon no longer looks at every chat each time something changes in one: a chat
  whose view did not change is skipped, so 2,000 chats cost 0.5 ms a state instead of 3.4 ms.
