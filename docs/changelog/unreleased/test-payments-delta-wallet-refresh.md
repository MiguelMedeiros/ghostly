---
section: For developers / Tests
---
- The extension's payments-delta test measures each change without the wallet, which the sink sends again whenever the engine refreshes it: a refresh landing between two posts on a slow runner made it fail (6,548 B against 2,130).
