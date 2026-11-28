---
section: For developers / Relays
---
- Prevent `infra/services/pkarr-relay` proxy reads (`GET`, Batch GET, and background refresh) from serving stale upstream packets older than the accepted `highWater` mark after `cacheTtlMs` expires: continue trying remaining upstreams for a fresh copy, fall back to the retained accepted payload while still in cache, or refuse with a transient upstream error instead of rolling back.
