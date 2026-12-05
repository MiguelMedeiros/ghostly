---
section: Fixed / CLI
---
- `profile restore` of a version 1 backup (`ghostly-cli-profile/1`) that names a file twice, puts a file inside another
  file or a folder where a file is, or holds a file name with a NUL in it refuses it with code `refused` (exit 1) and
  "This backup is damaged: it was changed or cut short". Before, it answered code `not_found` (exit 3), `bad_request` or
  `engine` (exit 1) with Node's own error naming the restore's hidden `.restoring-` folder, and a name given twice was
  restored (exit 0) with its second file over its first. A file name or path longer than the system takes still answers
  `bad_request` (exit 1), now as "A file name or folder path in this backup is too long for this file system"
  without the hidden folder. The `--json` shape (`{"error":{"code","message"}}`) is unchanged. It still leaves no
  profile behind.
