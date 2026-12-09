---
section: For developers / Tests
---
- The app's stylesheet no longer sets colours nothing reads: the accent's dim shade and the chat pattern, in all 8 themes, and the unused `unread` token (main CSS 445 B smaller). A test now fails when a theme sets a colour, or `@theme` declares a colour token, that no class or `var()` reads.
