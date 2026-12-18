---
section: Fixed / CLI
---
- Over the daemon's socket, an empty or blank value (as an unset variable in a script sends it) is now refused as `bad_request` naming the key in `companion.sync`'s `device`, `companion.on`'s `role` and `deviceSetSecret`, the `chat` of the `escrow.*` methods that take one optionally, `escrow.list`'s `state` and `escrow.market.list`'s `type` and `search`, as `ghostly companion sync ""`, `companion on --role ""` and `escrow list|market list --chat|--state|--type|--search ""` already refuse it. It was read as left out: the call synced with every enrolled device, took the default role, made a new random device-set secret, or listed every chat's escrows and every listing. Leaving the key out (or `null`) keeps the default as before.
