---
section: Fixed / CLI
release: 1.19
---
- `ghostly app served` now marks a served version that its publisher revoked after it was served (`revoked: true`,
  the `ghostly-revoke.json` it was read from in `revokedIn`, and the publisher's `reason`), and `ghostly app open`
  refuses it: exit 1, `refused`, `details: {reason: "revoked", detail: <the publisher's reason>}` ("app unserve it, or
  serve a newer version"), instead of sending a card every contact's app refuses. `app serve` and `app served` also
  show `revocations`: the `ghostly-revoke.json` files read for the app. As on `app serve`, a list that does not answer
  in 10 s, cannot be read or is not a valid list stops `app open` with that read's error (`timeout`, `unavailable`, or
  `refused` with `details.reason` `bad-revocation`), and `app served` still lists the app with the reason in
  `revocationUnknown`; a list that is not there (a 404 or 410, no file) revokes nothing. Before, only a new
  `app serve` of that bundle was refused. Apps served before this release are checked once they are served again.
