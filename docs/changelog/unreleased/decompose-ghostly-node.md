---
section: For developers / Everywhere
---
- Split `GhostlyNode` into cohesive domain managers (`StateSnapshot`, `IdentityOps`, `DeviceOps`, `WalletOps`, `GroupOps`, `TransportOps`, `FileOps`, `ChatOps` and `AppOps`) behind a thin composition root while keeping full RPC and prototype compatibility, and convert remaining non-global `emitState()` call sites (wake-push target updates, HyperDHT relay changes, hold storage updates and limited-mode restore checks) to scoped state invalidations.
