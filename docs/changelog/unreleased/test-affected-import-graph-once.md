---
section: For developers / Tests
---
- `npm run test:affected` builds the import graph of the repository once per run instead of once for every unit project it plans, and the draft tier's four runners plan in about 1 s instead of 3.8 s. The same plans come out. tools/scripts' own affected.test.ts takes 17 s instead of 82 s.
