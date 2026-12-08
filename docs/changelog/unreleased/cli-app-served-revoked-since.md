---
section: Fixed / CLI
release: 1.18
---
- `ghostly app served` now marks a served version that its publisher revoked after it was served (`revoked: true`,
  the `ghostly-revoke.json` it was read from in `revokedIn`, and the publisher's `reason`), and `ghostly app open`
  refuses it: exit 1, `refused`, `details: {reason: "revoked", detail: <the publisher's reason>}` ("app unserve it, or
  serve a newer version"), instead of sending a card every contact's app refuses. `app serve` and `app served` also
  show `revocations`: the `ghostly-revoke.json` files read for the app. A list that cannot be read (a timeout, an HTTP
  error, a moved file) reads as not revoked, as on `app serve`. Before, only a new `app serve` of that bundle was
  refused. Apps served before this release are checked once they are served again.
