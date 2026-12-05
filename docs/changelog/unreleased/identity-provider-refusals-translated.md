---
section: Fixed / Identities
---
- Adding an OpenPGP proof now says in the app's language what is wrong with what was pasted, the key or its signature:
  a private key pasted (and never to paste it anywhere), a signature over other text or a changed statement, a key that
  expired or was revoked, a weak hash, a signature dated in the future, more than one key or signature, a paste too
  large, and what keys.openpgp.org answered. The Nostr and Pubky signers' "nobody answered in time", an AT Protocol
  server that would not let Ghostly write or delete its record, and a sign-in provider whose keys could not be read
  are said in the language too. They read in English in every language before. Dates and statuses stay as values; a
  parser's own reason stays behind the ⓘ.
