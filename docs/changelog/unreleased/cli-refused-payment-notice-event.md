---
section: Fixed / CLI
---
- CLI: the line the app writes when it could not receive a contact's payment ("Could not receive 21 sats: ...") is now a `chat.notice` event, not `message.received`: `{chat, message, notice}`, with `notice` `{type: "paymentRefused", reason, amount?, network?, method?}` (the last three when known). A `listen --type message.received` or a hook on that type no longer gets this line, and `listen --turns` no longer starts an agent turn from words the contact never wrote.
