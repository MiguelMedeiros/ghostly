---
section: Fixed / CLI
release: 1.18
---
- CLI: `react`, `pin` and `send --reply` refuse a 1:1 chat's joined line ("👋 Bob joined"), as the app does, which offers no reaction, pin or reply on it. Before, the CLI sent the contact a reaction their app never showed, or a pin and a reply pointing at that line. A reaction said on one before can still be taken back with `react --remove`.
