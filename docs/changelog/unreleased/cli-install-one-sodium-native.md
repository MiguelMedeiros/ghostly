---
section: Fixed / CLI
---
- `npm install -g @ghostlytools/cli` downloads and unpacks `sodium-native` 4.3.3 once instead of twice: the install
  is about 14.6 MB smaller (270 packages instead of 272). Every package still gets the same versions of its
  dependencies.
