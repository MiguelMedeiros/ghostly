---
section: Fixed / CLI
---
- `profile restore` refuses a backup that names a file twice, puts a file inside another file, holds a file name with
  a NUL in it or carries a second store with code `refused` and "This backup is damaged: it was changed or cut short",
  as it does every other changed backup. Before, it answered code `engine` (or `not_found`) with Node's own error
  naming the restore's hidden `.restoring-` folder. It still leaves no profile behind.
