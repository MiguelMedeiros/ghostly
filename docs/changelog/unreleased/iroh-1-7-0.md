---
section: For developers / Dependencies
---
- Iroh moves from 1.5.0 to 1.7.0 in the Desktop, its transports and the browsers' build at once, with `packages/iroh-web/pkg` rebuilt (2.82 MB wasm, 1.07 MB gzipped, from 2.78 and 1.05). The relay client still offers every relay protocol version by default, so relays on older iroh-relay keep working, and it still looks relay names up through the Desktop's own resolver (its shared cache and its pause after a failed lookup). A browser on 1.7.0 pairs with a Desktop still on 1.5.0.
