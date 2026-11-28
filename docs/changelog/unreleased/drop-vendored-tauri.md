---
section: For developers / Desktop
---
- Enforce non-`main` WebView post-message IPC byte limits through a Desktop plugin (`ipc_limit`) and drop the vendored `tauri` copy under `apps/desktop/vendor/tauri/` so Desktop builds directly against crates.io `tauri`.
