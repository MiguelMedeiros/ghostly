---
section: Fixed / CLI
---
- `identity share` of a proof past its end now answers `refused` with when it expired and the command that makes a new
  one (`ghostly identity add <provider>`). Before, it answered code `engine`, which a script reads as Ghostly failing,
  in the app's words "Make a new proof in your profile". Nothing is sent, as before.
