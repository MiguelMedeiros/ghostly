---
section: Fixed / CLI
---
- `ghostly app serve` updating a served app to a newer version on a running daemon now announces the new version in every chat where the app is already open, so the contact's side hears `app.opened` / `chat.peer` with the updated version and reconnects re-announce it instead of the older one.
