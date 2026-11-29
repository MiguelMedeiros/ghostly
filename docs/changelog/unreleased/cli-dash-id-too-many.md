---
section: Fixed / CLI
---
- A group, draft or payment id that starts with a dash, on a line with a word too many (`ghostly group show -wtTajMuVtb91WDQOVyEcg extra`), is refused as `Too many arguments: <usage>` again. Since 1.15.0 it was `Unknown option -wtTajMuVtb91WDQOVyEcg`, which called the id itself a mistyped option. A mistyped option before the chat (`chat history --limt 5 alice`) is still refused as that option. Same `usage` code and exit 2; only the `message` changes.
