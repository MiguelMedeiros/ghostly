---
section: For developers / Tests
---
- A merge queue run started by a `queue` label (or `queue:priority`, or `queue:hold` taken off) is named `Merge queue: label on <head>`, no longer `Merge queue: CI ended on <head>`, as no CI run ended then. A run that replaced it while it waited still serves that head.
