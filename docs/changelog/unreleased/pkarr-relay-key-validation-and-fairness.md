---
section: For developers / Relays
---
- Validate Ed25519 curve points in `infra/services/pkarr-relay` key checks, avoid counting upstream `4xx` request refusals (other than `408`/`429`) against the shared upstream circuit breaker, add per-address fairness at the global push connection cap, and close unsubscribed WebSocket connections after `unsubscribedIdleMs`.
