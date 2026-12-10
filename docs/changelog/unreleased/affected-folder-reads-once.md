---
section: For developers / Tests
---
- `npm run test:affected` and the draft tier's runners plan a large change faster: finding the tests that read a changed folder from disk compared each folder a test names with every changed file. That step took 5 s for an 852-file change and 7 s for a 1229-file one; both now take under 1 s, with the same tests picked.
