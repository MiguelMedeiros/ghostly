---
section: Fixed / CLI
---
- Installing the CLI from npm no longer fetches `keet-identity-key`, `bip39-mnemonic` and `sodium-hmac` (920 KB unpacked, 3 of 279 packages): nothing in the CLI has loaded them since Keet proofs are checked without the Keet SDK. A test now fails when the CLI's package.json installs a package its bundle never loads.
