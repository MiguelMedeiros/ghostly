---
section: Fixed / Extension
---
- The extension's chat page opens with about 89 KB less to load (gzip; 316 KB of script): since 1.14.0 a message's "waits" mark brought the whole chat protocol into the page, which only the extension's background engine runs.
