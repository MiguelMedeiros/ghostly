---
section: Fixed / Relays
---
- Settings > Network no longer says "Saved" for a Pkarr relay typed with a query or a fragment in it (`https://relay.example.org/?key=abc`): it says "Not a relay address" with that relay under the relay list, as the Iroh relays already did, and saves nothing. Before, the relay was saved without its query or fragment, which were dropped without a word, so a relay that needs its `?key=` was asked without it.
