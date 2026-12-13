---
section: Fixed / CLI
---
- `profile restore` of a version 1 backup (`ghostly-cli-profile/1`) whose file list holds an entry that is not a file,
  or a file whose data is not text, refuses it with code `refused` (exit 1) and "This backup is damaged: it was changed
  or cut short". Before, it answered code `engine` with Node's own error ("Cannot read properties of null", "The first
  argument must be of type string"), and a file whose data was a list of numbers was restored as those bytes. The
  `--json` shape (`{"error":{"code","message"}}`) is unchanged. It still leaves no profile behind.
