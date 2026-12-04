---
section: Fixed / CLI
---
- `ghostly chat pay-request` on a contact's Cashu request no longer sends the ecash when, while the chat was being opened for the payment, the contact's app said the request was already paid from another wallet or closed. Before, the request was paid twice, or ecash went to a request whose wallet is gone.
