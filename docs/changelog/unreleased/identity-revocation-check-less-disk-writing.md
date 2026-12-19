---
section: Fixed / Identities
---
- The twice-daily check of your contacts' identity proofs for a revocation writes far less to disk: each save of its progress now holds only the proofs checked since the last save, instead of the whole list so far once a minute. With 1,000 contacts of 3 proofs each, one check wrote about 25 MB; it now writes about 0.3 MB. Its progress is now kept in parts beside the single record earlier versions kept: a check an earlier version began goes on from where it was, and if you go back to an earlier version during a check, that version starts the check again from the beginning, so no proof is skipped. Clear all data removes the parts too.
