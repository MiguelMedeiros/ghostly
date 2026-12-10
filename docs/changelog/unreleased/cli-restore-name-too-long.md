---
section: Fixed / CLI
---
- `profile restore` of a version 2 backup whose file name is longer than the disk takes, or whose path is longer than
  the system allows, answers "A file name or folder path in this backup is too long for this file system". Before, its
  message named the restore's hidden `.restoring-` folder and said "at most 255 bytes" even when every name was
  shorter. The code (`bad_request`, exit 1) and the `--json` shape (`{"error":{"code","message"}}`) are unchanged. It
  still leaves no profile behind.
