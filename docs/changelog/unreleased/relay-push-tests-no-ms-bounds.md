---
section: For developers / Tests
---
- The relay push tests in `relayPoolPush.test.ts` and `relaySubscribe.test.ts` no longer time a push in milliseconds (under 10 or 50 ms), which a busy machine missed: they check that each update came over the WebSocket or SSE stream with no HTTP read of the relay, and the LinkSession test sets its poll paces past the test, so a message or signal reaches the other side only by push. The 30-key GET reduction test has its own 20 s timeout and measures its no-push baselines over 2 rounds instead of 10 on one relay (about 0.7 s -> 0.2 s).
