---
section: Fixed / Wallets
---
- Wallets stop checking their servers while the network switch is off or the app is in the background. The Ark, Bark,
  Spark and USDT wallets read their balance every 8 to 10 seconds even then; now they wait, and read once as soon as
  you come back or turn the network on, so a payment that arrived meanwhile shows at once. Sending, receiving and the
  wallet's refresh work as before. The command line keeps checking while its network setting is on.
