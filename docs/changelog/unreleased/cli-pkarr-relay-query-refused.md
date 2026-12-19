---
section: Fixed / CLI
---
- `ghostly settings set` refuses a Pkarr relay given with a query or a fragment in it (`https://relay.example.org/?token=abc`), as Settings > Network now does: it says "relays: leave the ?query and #fragment out of the address" with the address named without them, and saves nothing. Before, it answered with exit 0 and the relay was saved without its query, so a relay that needs a token there was asked without it.
