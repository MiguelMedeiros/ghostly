---
section: For developers / Tests
---
- Two devices UI test files (`deviceAddFull`, `deviceMoveStartedElsewhereFocus`) no longer wait out the real 3 s device-set poll in each of their 8 tests: they move the poll's clock on instead, ~3.1 s -> ~0.1-0.9 s a test, about 25 s less of the app suite.
