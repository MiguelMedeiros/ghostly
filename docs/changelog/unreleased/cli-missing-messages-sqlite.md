---
section: Fixed / CLI
release: 1.15
---
- Refuse to open a CLI profile whose `db/messages.sqlite` store is missing or empty once its messages have moved there, instead of creating a new empty message store and opening every chat with no history.
