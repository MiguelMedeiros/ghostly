---
section: Fixed / CLI
---
- `identity share` of a proof past its end now answers `refused` with when it expired and how to make a new one: the
  `ghostly identity add <provider> <subject>` line that proves the same identity again, or the app for a sign-in proof.
  Before, it answered code `engine`, which a script reads as Ghostly failing, in the app's words "Make a new proof in
  your profile". Nothing is sent, as before.
