---
section: Fixed / CLI
---
- `ghostly identity share` now refuses a proof of a kind the contact's app said it cannot verify (code `refused`), as the app's identity picker does, and shares nothing. Before, it answered the proof as shared, and the contact's app refused it later, seen only in `ghostly identity contact`.
