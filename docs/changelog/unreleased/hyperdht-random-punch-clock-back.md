---
section: Fixed / Relays
---
- The self-hosted HyperDHT relay, the CLI and the Desktop app no longer stop holepunching to contacts behind a random NAT (many mobile networks and carrier-grade NATs) for as long as their host clock was set back, once one such holepunch had run before. They allow one every 20 seconds again, timed by a clock that never runs back, so a clock step can no longer close that gap for an hour or open it early. A self-hosted HyperDHT relay gets the fix once its image is rebuilt.
