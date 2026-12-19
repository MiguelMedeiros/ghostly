---
section: For users / Wallets
release: 1.20
---
- Every profile now has the wallets that need no setup, on by default: Cashu, USDT, Ark (Arkade), Bark (Second's Ark)
  and, in the official apps, Spark. Profiles you already have get the ones they are missing once, at the next start, in
  the background; a wallet you already have of a kind is left as it is, and one you remove from now on, or skip, is
  never made again. One you removed before this version left no trace, so it may come back once, empty and with new
  keys. Bitcoin on-chain is not one of them: on Mainnet it needs a source of your own. Create your first wallet makes
  the same ones on the network you pick.
- Each of these wallets reaches its own servers at every start: the Cashu mints, the Ethereum RPC for USDT, Breez for
  Spark, arkade.computer and mempool.space for Ark, ark.second.tech and mempool.second.tech for Bark. An Ark, Bark or
  Spark wallet made this way that is still empty and that you never opened stays quiet: Ark reads once at start, Bark
  and Spark do not even load, and then they read only while the Wallet page is open, when a coin arrives on Ark, or
  when a payment needs them. Once one has held money or you opened it, it keeps the usual pace. Hide my IP from
  contacts still hides your address from contacts only; these servers see it, as they did for the wallets you made
  yourself. They hold nothing until you receive, and an empty wallet never asks for a backup.
