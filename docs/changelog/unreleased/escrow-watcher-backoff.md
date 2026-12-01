---
section: Fixed / Chat
---
- An escrow left joined, funded or disputed no longer asks the block explorer about its address every 15 seconds for as long as it stays open: the app checks every 15 seconds right after a change, then less and less often (hourly for an escrow joined and unfunded for over a day), and again at once when a message about the escrow arrives.
