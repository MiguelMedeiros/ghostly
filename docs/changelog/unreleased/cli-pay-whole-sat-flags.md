---
section: Fixed / CLI
---
- On the socket API, `pay` with an invoice checks that its `amount` and `maxFee` are whole sats before it asks the mint for a quote. Before, a bad `amount` or `maxFee` was refused only after the mint had quoted the invoice.
