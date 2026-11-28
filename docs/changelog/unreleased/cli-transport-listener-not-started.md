---
section: Fixed / CLI
---
- `ghostly chat transport <chat> hyperdht` with no daemon running chooses HyperDHT, instead of refusing every time with "This app has no HyperDHT running": the command had just opened the chat and its HyperDHT listener was not up yet. A transport whose listener cannot start (Iroh's relay out of reach) is still refused, now with why and where its relays are set.
