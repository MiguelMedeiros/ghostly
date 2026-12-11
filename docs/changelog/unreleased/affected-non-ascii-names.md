---
section: For developers / Tests
---
- `npm run test:affected` and the draft tier's runners read a changed or new file whose name has a non-ASCII character (`café.test.ts`) by its real name, and run the tests it reaches. Git printed such a name in quotes, with each of its bytes as an octal escape, so it was taken as deleted and its project's tests were skipped. `npm run test:map -- --base=<ref>` holds such a new test file to declaring what it covers, as any other.
