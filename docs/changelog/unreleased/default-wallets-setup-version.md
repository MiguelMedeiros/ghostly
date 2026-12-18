---
section: For developers
release: 1.20
---
- The engine's `settings.walletSetup` (in `getState`) gains `version` (2 now; absent means 1): the version of the
  default wallet list a profile was brought to. A profile without the record is set up too, not only a new one. Only
  the engine writes it; the CLI never runs the setup, so a CLI-only profile has no such record.
