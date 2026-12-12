---
section: Fixed / Relays
---
- The self-hosted Pkarr relay takes new records again after its host clock is set back by more than 10 minutes (by hand, a restored VM, a step after a resume). Before, it answered 409 to every new record of a key it had held for a few minutes, and kept serving the older one, until the clock was right again; as a proxy it kept serving its older copy even when the upstream relay had the new one. It now never lets the clock it dates packets by run back while it runs, so older records put again and records dated far ahead are still refused.
