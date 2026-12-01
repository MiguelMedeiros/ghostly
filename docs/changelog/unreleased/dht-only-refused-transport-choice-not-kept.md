---
section: Fixed / Transports
---
- A chat on DHT only, set to Iroh (or the HyperDHT) while that transport could not start (Iroh's relay out of reach), is refused and keeps the connection choice it had. Before, the chat said the refused transport was chosen while it ran on Automatic, nothing moved it there once that transport was back, and the next start did, unasked.
