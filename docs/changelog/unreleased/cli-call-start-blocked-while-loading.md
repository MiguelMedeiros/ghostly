---
section: Fixed / CLI
---
- `call start` no longer calls a contact you block while it gets the call ready (the first call loads the audio and
  connection code, which takes a moment). It answers `unavailable` with "You blocked this contact. Unblock them to
  call" and sends nothing. Before, the call rang on their side for a minute and ended as unanswered.
