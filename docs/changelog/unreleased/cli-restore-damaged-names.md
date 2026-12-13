---
section: Fixed / CLI
---
- `profile restore` refuses a backup that names a file twice, puts a file inside another file, holds a file name with
  a NUL in it or carries a second store with code `refused` and "This backup is damaged: it was changed or cut short",
  as it does every other changed backup (exit 1). Before, it answered code `engine` (exit 1) or, for a file inside
  another file, `not_found` (exit 3), with Node's own error naming the restore's hidden `.restoring-` folder. The
  `--json` shape (`{"error":{"code","message"}}`) is unchanged. It still leaves no profile behind.
