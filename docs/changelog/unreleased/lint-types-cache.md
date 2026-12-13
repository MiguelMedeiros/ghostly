---
section: For developers / Tests
---
- CI's "Frontend lint and types" starts ESLint and the ten tsc programs from dev's cache of the day instead of from nothing: ESLint keeps each file's result by its content, and `npm run typecheck -- --build-info <dir>` runs every tsc incremental with its `.tsbuildinfo` in that folder. With no change, ESLint took 1.4 s instead of 107 s and the type check 15 s instead of 78 s on a 16-core machine.
