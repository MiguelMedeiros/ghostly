---
section: For developers / Relays
---
- Harden `infra/services/pkarr-relay` against fresh-key rollback floods (per-IP new-key budget and age-protected monotonic high-water floor), `subscribe`/`unsubscribe` outbound snapshot churn (outbound byte accounting, per-connection snapshot cooldown, and WebSocket control-op rate limit), and upstream refresh starvation past 64 subscribed keys (full-cycle bounded worker pool with per-IP fair round-robin scheduling).
