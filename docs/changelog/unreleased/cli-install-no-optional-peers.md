---
section: Fixed / CLI
---
- `npm install -g @ghostlytools/cli` no longer downloads TypeScript and the browser-only fallback of the sodium crypto library, which the CLI never loads: the install is about 24 MB and 11 packages smaller.
