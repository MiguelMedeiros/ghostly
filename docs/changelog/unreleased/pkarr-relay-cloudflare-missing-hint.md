---
section: Fixed / Relays
---
- A self-hosted Pkarr relay with `GHOSTLY_RELAY_CLOUDFLARE=1` now logs once "requests arrive without CF-Connecting-IP though GHOSTLY_RELAY_CLOUDFLARE is set: each counts as the proxy, so have the proxy write it or leave the setting out" when a request comes without that header (a tunnel or proxy that does not write it, or the relay reached directly). Before, every such client shared one address's limits and the log showed only `refused` lines. The HyperDHT relay already said this.
