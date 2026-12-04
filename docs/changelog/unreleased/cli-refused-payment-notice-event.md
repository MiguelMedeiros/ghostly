---
section: Fixed / CLI
---
- CLI: the line the app writes when it could not receive a contact's payment ("Could not receive 21 sats: ...") is a `chat.notice` event with its `notice`, not a `message.received`, so `listen --turns` no longer starts an agent turn from words the contact never wrote.
