---
section: For developers / Tests
---
- `npm run check:desktop-bundle` with `VITE_TRANSLATE=1` checks again that the Desktop build carries the four commands the translation module asks of Rust. It read only calls written as `invoke("...")`, and that module sends its commands through a helper of its own, so with the flag on the check asked nothing more of the bundle. A module behind a build flag in which the check finds no command now fails it.
