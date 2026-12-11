---
section: Fixed / CLI
---
- The npm package of the CLI is about a quarter smaller (tarball 13.4 to 9.9 MB, 42.7 to 29.9 MB installed): its source maps no longer carry a copy of every source file. `node --enable-source-maps` still names the src/ file and line of each stack frame.
