---
section: For developers / Relays
---
- Harden `infra/services/pkarr-relay` against one-shot fresh-key rollback floods (per-IP new-key budget and Segmented LRU protecting established keys without locking out honest new keys), `subscribe`/`unsubscribe` outbound snapshot churn (paced per-IP outbound byte budget, per-connection snapshot cooldown, and subscribe-only WebSocket op limit), and upstream refresh starvation past 64 subscribed keys (bounded per-IP fair round-robin worker pool with a dedicated per-IP refresh budget).
