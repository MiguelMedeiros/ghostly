---
section: Fixed / Chat
---
- Cancelling an escrow that is already funded or already cancelled (`ghostly escrow cancel`) is now refused before anything is posted, naming its state, and for a funded escrow pointing to `escrow refund`. Before, it answered success and posted a "Cancelled" message to everyone while the escrow stayed funded and open, and a second cancel dropped its new reason without a word.
