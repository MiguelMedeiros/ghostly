---
section: Fixed / Wallets
---
- Moving the profile to another device now waits while a Mainnet Lightning or on-chain wallet cannot read its balance, instead of trusting the last balance it read. An empty balance read earlier no longer lets the profile move when money may have arrived since.
