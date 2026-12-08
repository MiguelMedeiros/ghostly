---
section: For developers / Tests
---
- The draft tier's estimate of each unit run counts only the test files a change reaches through imports left at run time, as `vitest related` does: type-only imports no longer put hundreds of UI and engine test files in it. A change to `packages/browser/src/devices/turn.ts` was estimated at 806 UI files (838 s) and the UI cut in halves on two runners; the halves ran 6 and 8 files. Over the last 80 merges, 13 no longer cut the UI and 4 place its second half on the runner that really is lightest.
