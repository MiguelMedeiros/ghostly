---
section: For developers / CI
---
- `bump-version.mjs` refuses a version that is not after the tree's (a typo, 1.13.9 → 1.13.8) or whose `v*` tag already exists, before it writes any file: it used to write a second changelog section for that version and file dev's entries under a release that never had them.
