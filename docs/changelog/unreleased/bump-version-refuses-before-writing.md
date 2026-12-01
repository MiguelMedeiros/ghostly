---
section: For developers / CI
---
- `bump-version.mjs` refuses a bump with a file it would not change (already at the new version, or a format its pattern no longer matches) before it writes any file: it used to have rewritten every package.json and the crate by then.
