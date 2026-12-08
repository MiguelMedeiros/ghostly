---
section: Fixed / Apps
---
- Apps: an install screen opened from a chat card or a store listing whose link now holds another build under the
  version named (the same number, other bytes) now says what that is. From a card: "This link holds another copy of
  the version the card named."; from a store's listing: "The link holds a version this store has not listed yet.".
  Before, both said "This link holds a different copy of a version you have. Ghostly kept yours.", to someone who had
  no copy and of which nothing was kept. Install's own clash with a version installed keeps that line.
  The engine's `appPreview` (`ghostly engine appPreview`) now refuses that card with the code `other-copy` and that
  listing with `unlisted`, where both were `equivocation`; `equivocation` stays only for Install's clash with the
  version installed.
