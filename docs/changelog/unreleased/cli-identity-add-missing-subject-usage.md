---
section: Fixed / CLI
---
- `ghostly identity add ssh` (or `domain`, or any proof made in two steps) with no subject is now a usage error, exit 2,
  said before the profile opens. It was `bad_request`, exit 1, and without a daemon it first opened the profile and
  started every chat. The daemon's `identity.add` answers `usage` too.
