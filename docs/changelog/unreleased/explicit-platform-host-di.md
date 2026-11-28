---
section: For developers / Everywhere
---
- Retire Vite bundle-time UI module swapping in `packages/browser/vite-plugin.ts` in favour of explicit `UiPlatformAdapter` registration via `registerPlatformHost()` in `apps/ui/src/lib/platformHost.ts`.
