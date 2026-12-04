---
section: Fixed / Wallets
---
- A Lightning invoice that expires while its payment is being reviewed is refused at Pay with "That invoice has
  expired" on every Lightning card (NWC, LND, Core Lightning, WebLN and the others), before the card's wallet is
  asked to pay it and before the payment is listed. Before, only the Cashu mints refused it at Pay: another card
  handed it to its wallet, whose refusal could leave the payment listed as "being checked".
