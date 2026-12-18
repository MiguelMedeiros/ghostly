---
section: Fixed / Relays
---
- Settings > Network no longer says "Saved" for a Pkarr relay typed with a user and password in it (`https://user:secret@relay.example.org`): it says "Leave the user and password out of the address" under the relay list, as the push relay already did, and saves nothing. Before, the relay was saved without its user and password, which were dropped without a word, so a relay that needs them was asked without them.
