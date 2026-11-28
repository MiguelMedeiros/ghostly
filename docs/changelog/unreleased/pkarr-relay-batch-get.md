---
section: For developers / Relays
---
- `RelayTransport` coalesces concurrent reads for the same Pkarr relay and budget lane into a CORS-simple `POST <relay>/batch` (up to 64 keys per request, counting as one HTTP round-trip against the relay budget) while keeping per-key Ed25519 verification and timestamp freshness checks. Unconfirmed relays that reject `POST /batch` (`4xx` other than `429`, `501`, non-JSON 2xx responses, or status-less CORS/network failures on the probe) are cached as single-GET only for an hour and fall back to `GET /<key>` with no circuit-breaker or budget penalty.
