---
section: Fixed / CLI
release: 1.15
---
- Strip `GHOSTLY_PROFILE_PASSPHRASE` from child process environments (`listen --exec` hooks, `ffmpeg`, translation helpers, `ps`, and `xattr`) and clear it from `listen` and one-shot CLI processes once the profile store is opened.
