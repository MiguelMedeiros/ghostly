---
section: Fixed / CLI
---
- `profile restore` of a version 1 backup (`ghostly-cli-profile/1`) that names a file twice, puts a file inside another
  file or holds a file name with a NUL in it refuses it with code `refused` and "This backup is damaged: it was changed
  or cut short". Before, it answered code `not_found` or `engine` with Node's own error naming the restore's hidden
  `.restoring-` folder, and a name given twice was restored with its second file over its first. It still leaves no
  profile behind.
