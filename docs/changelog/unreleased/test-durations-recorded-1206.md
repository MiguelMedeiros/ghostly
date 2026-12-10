---
section: For developers / Tests
---
- `tools/scripts/test-durations.json` is recorded again from five green runs: 87 of the app's 878 UI test files had no time, one file short of the 90% floor `tools/scripts/test/affected.test.ts` asks for, so any pull request that added a UI test file failed "Frontend tests (app)". Every UI test file has a time now.
