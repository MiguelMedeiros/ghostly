---
section: Fixed / Wallets
---
- An invoice of a Lightning card (LND, NWC, Breez, WebLN, Fedimint) paid right as it expired is now seen as paid, and its chat request closes. The card took its node's word that the invoice had expired at once, and never asked again, so the sats could reach the node while the request stayed open. The invoice now gets the same minute of grace past its expiry that Cashu invoices get.
