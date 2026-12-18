---
section: Fixed / CLI
---
- `ghostly settings set` refuses a Pkarr relay given with a user and password in it (`https://user:secret@relay.example.org`), as Settings > Network now does: it says "relays: leave the user and password out of the address" with the address named without them, and saves nothing. Before, it answered with exit 0 and the relay was saved without its user and password, so a relay that needs them was asked without them.
