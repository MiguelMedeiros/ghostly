---
section: Fixed / Identities
---
- A published Public DID stays Published when only its hourly refresh fails (offline, or a relay hiccup), instead of turning to Not published with a red relay error, for as long as the last copy that went out can still be found (about two hours); after that it says Not published again, also when the device's clock was set back since that copy went out. While the device has no network, a DID not yet published says it is waiting for the network, and with the network turned off in Settings it no longer says it is trying again.
