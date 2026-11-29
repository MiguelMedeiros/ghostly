---
section: For developers / Relays
---
- Add `If-Match` to `infra/services/pkarr-relay` CORS allowed headers, enforce `If-Match` compare-and-swap preconditions (`412`) in standalone mode, forward `If-Match` and propagate `412`/`428` responses cleanly in proxy mode without tripping upstream circuit breakers, and answer standalone `NetworkOnly` single and batch reads from the local store so device-set turn reads and chained proxies see held records.
