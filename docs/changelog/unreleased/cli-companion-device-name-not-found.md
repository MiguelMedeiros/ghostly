---
section: Fixed / CLI
---
- `ghostly companion on --revoke <device>` and `ghostly companion sync <device>` with a name no enrolled device has (a
  typo of one) now answer `not_found` (exit 3): `No enrolled companion device "Laptp" (ghostly companion status)`.
  Before, they answered `bad_request` (exit 1) that "device takes a 52-char z-base-32 deviceId or 43-char base64url
  Ed25519 key", which named no flag and did not say that a device's name works too. A mistyped or cut key still answers
  `bad_request` (exit 1) with what a key looks like, now under the flag typed (`--revoke` or `<device>`).
