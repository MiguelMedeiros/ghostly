---
section: For developers / Relays
---
- `infra/services/pkarr-relay`: a Batch GET or Batch PUT sends its keys upstream a few at a time (`GHOSTLY_RELAY_UPSTREAM_CONCURRENCY` running, split across the upstreams for a PUT), so one client's 64-key batch no longer takes every place in the shared upstream queue: another client's lookups made meanwhile are answered instead of coming back `null`, and a 64-entry Batch PUT with two upstreams sends every entry.
