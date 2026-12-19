---
section: Fixed / Relays
---
- The Pkarr relay pkarr.miguelmedeiros.dev (and any self-hosted Pkarr relay in front of an upstream one) tries a publish once more, about 1.5 s later, when the upstream answered that no DHT node confirmed it, so an occasional publish no longer fails there. Before, that answer always reached the app as `502 Upstream relay unavailable` and the relay kept nothing. The retry only runs while the app's 10 s request time still allows it (`GHOSTLY_RELAY_UPSTREAM_PUT_RETRY_MS`, `GHOSTLY_RELAY_UPSTREAM_PUT_BUDGET_MS`), and the relay's log now gives the reason an upstream gave for a `5xx` (`upstream put_http_500 <reason>`), with no key or address in it.
