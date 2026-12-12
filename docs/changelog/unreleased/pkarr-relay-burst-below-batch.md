---
section: Fixed / Relays
---
- A self-hosted Pkarr relay with `GHOSTLY_RELAY_BURST_BYTES_PER_IP` set below what one 64-key batch weighs (for example 64 KiB, under the roughly 87 KB of a busy profile's batch read or write) no longer refuses those batches forever with `429` and a `Retry-After: 1` that never came true. A request or answer heavier than the burst now passes once the address's byte budget is full and leaves it below zero, as the HyperDHT relay's budget already did, so the address waits until it is paid off at `GHOSTLY_RELAY_BYTES_PER_SECOND_PER_IP` before its next request. A refused request's `Retry-After` now says how long that takes. A flood from one address is still turned away, and the default burst (256 KiB) is unchanged.
