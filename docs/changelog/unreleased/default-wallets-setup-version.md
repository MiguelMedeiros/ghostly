---
section: For developers
release: 1.20
---
- The engine's `settings.walletSetup` (in `getState`) gains `version` (2 now; absent means 1): the version of the
  default wallet list a profile was brought to. A profile without the record is set up too, not only a new one.
- It also gains `removed`: the default kinds whose Mainnet wallet the person removed (`walletRemove`, from the app or
  the CLI). The setup never makes them again, at any later start or list version. A removal on a profile without the
  record writes one at `version: 0` (not set up yet), so a CLI-only profile has a record once it removes a default
  Mainnet wallet. Only the engine writes the record; a settings patch cannot.
