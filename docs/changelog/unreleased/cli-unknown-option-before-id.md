---
section: Fixed / CLI
---
- A mistyped option before the chat, group or file of a command that takes a fixed number of them (`ghostly chat history --limt 5 alice`, `group show --sho-secret team`, `file list --bogus-opt alice`) is now refused as that option, as it is after the chat: `Unknown option --limt for ghostly chat history (did you mean --limit? ghostly help chat history)`. Before, the word was taken as the chat and the line answered `Too many arguments: <usage>`, which did not name the typo. Same `usage` code and exit 2; only the `message` changes. A chat, group or file id that starts with a dash, with no word too many, is still taken as the id, and a mistyped option alone (`chat show --bogus-opt`) is still looked up and not found (exit 3).
