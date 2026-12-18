---
section: For developers / Dependencies
---
- HyperDHT moves from 6.36.0 to 6.37.0 in every copy at once: the packages, the Desktop's sidecar and the relay for browsers, with `tools/patches/hyperdht+6.37.0.patch` renamed to match (6.37.0 does not carry our open-NAT fix yet). Upstream: a server can turn a connection away as busy, and the dialler then fails fast with PEER_BUSY; Ghostly turns none away.
