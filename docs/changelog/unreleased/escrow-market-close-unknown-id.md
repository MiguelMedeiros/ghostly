---
section: Fixed / CLI
release: 1.17
---
- `ghostly escrow market close` closes only an active listing of yours in that chat or group. Any other id (a typo,
  another member's listing) is now `not_found` (exit 3, it was exit 0) and posts nothing, where it used to post a
  closing message for a listing that did not exist. Closing your listing again answers as the first close did and
  posts nothing.
