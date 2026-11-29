---
section: For developers / Relays
---
- Validate Ed25519 curve points in `infra/services/pkarr-relay` key checks (with cheap z32 spelling and key-count caps checked before curve math, plus a per-IP `keyChecksPerMinutePerIp` budget), avoid counting upstream `4xx` request refusals (other than `408`/`429`) against the shared upstream circuit breaker, add per-address fairness at the global push connection cap, and close unsubscribed WebSocket connections after `unsubscribedIdleMs`.
