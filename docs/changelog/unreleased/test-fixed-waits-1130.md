---
section: For developers / Tests
---
- Three unit tests stop waiting out real time they do not measure: two chat list tests in `chatPageSync.test.tsx` pass the 3 s refresh polls on fake time (3.45 s -> 0.3 s each), and the CLI's clipboard guard test in `serviceHost.test.ts` gives its fake page the length its body has, so the last request no longer waits 6 s for bytes that never come (6.1 s -> 0.1 s).
