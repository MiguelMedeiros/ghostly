---
section: Fixed / CLI
---
- `ghostly wallet faucet` takes only `cashu`, `lightning` and `usdt`, the wallets whose test coins Ghostly asks for
  itself. Another wallet type is now a usage error (exit 2) before the profile opens, saying where its test coins come
  from: `wallet faucet bitcoin` says a Testnet bitcoin wallet gets them from its network's own faucet, paid to
  `ghostly wallet address bitcoin` (arkade and spark the same; fedimint and bark say theirs). Before, bitcoin,
  arkade, spark, fedimint and bark opened the profile and answered `unavailable` (exit 1), "open it instead", which a
  script would retry.
