---
section: Fixed / CLI
---
- `listen --cursor` writes its file in place, the number over the one before, instead of making a new file and renaming it over the cursor for every event it handles. On a busy Linux disk each of those renames could hold the listener (and the daemon, when `listen` is it) for up to seconds. The file now holds the number padded to 19 digits; a cursor written by an older version is read as before, and older versions read the new one.
