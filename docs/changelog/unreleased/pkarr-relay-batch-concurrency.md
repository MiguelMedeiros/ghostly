---
section: For developers / Relays
---
- Bound per-request upstream worker concurrency in `infra/services/pkarr-relay` Batch GET and Batch PUT, coalesce concurrent cold-miss upstream GETs for the same key, and report partial Batch GET upstream errors in `errors` instead of `null` (handled by `@ghostly/core` `parseBatchResponse` so transient overload fails over instead of marking records missing).
