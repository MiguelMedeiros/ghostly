---
section: Fixed / CLI
---
- `ghostly listen --cursor <file>` with a named pipe left where the cursor goes says "is not a file: name a file" and stops at once. Before, it waited for ever at the start, printing nothing, to read the pipe (with or without `--since`); its writes already refused a pipe.
