---
section: Fixed / Everywhere
---
- An app or CLI daemon left running no longer holds on to more and more spent timers of the identity proofs' hourly republish, 15-minute re-check and 5-minute challenge expiry (17 more an hour, about 12,000 after a month): it keeps only the ones still to come.
