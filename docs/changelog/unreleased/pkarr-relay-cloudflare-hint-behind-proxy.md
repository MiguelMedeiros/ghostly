---
section: Fixed / Relays
---
- A self-hosted Pkarr relay with `GHOSTLY_RELAY_PROXIES` set no longer logs "requests carry CF-Connecting-IP but GHOSTLY_RELAY_CLOUDFLARE is not set: every client counts as the proxy" when a request carries that header. Behind nginx or Caddy each client already counts by `X-Forwarded-For`, and the header is one a client wrote; doing what the line said would have let every client choose the address it counts as. The HyperDHT relay already stayed quiet there.
