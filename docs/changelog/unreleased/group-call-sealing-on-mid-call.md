---
section: Fixed / Calls
---
- A group admin turning on end-to-end sealing during a group call no longer drops everyone in it with "the call's key isn't here": the call joins again sealed once the key is in, its window staying open, and never unsealed meanwhile. In a browser that can't seal call media, the call ends saying so, as Join call does.
