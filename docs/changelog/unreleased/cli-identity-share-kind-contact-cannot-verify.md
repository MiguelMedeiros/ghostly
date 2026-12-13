---
section: Fixed / CLI
---
- `ghostly identity share <chat> <id>` of a proof of a kind the contact's app said it cannot verify now exits 1 with `{"error":{"code":"refused","message":"Your contact's app cannot verify <kind> yet, so this proof is not shown to them: share another kind (ghostly identity list)"}}`, as the app's identity picker refuses it, and nothing is sent. Before, it exited 0 with `{"chat","shared"}` and the contact's app refused the proof later, seen only in `ghostly identity contact`. A contact whose app hasn't said what it verifies (an older app, or a chat not connected now) is unchanged.
