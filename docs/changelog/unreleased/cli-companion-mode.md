---
section: For users / CLI
---
- Add `ghostly companion` (`companion status`, `companion on`, `companion off`, `companion sync`) and `companion.*` stream events (`companion-sync/1`, WISP 07): run a headless CLI daemon as a 24/7 end-to-end companion peer storing encrypted-ready chat, group, contact and non-secret setting deltas in `<profile>/companion.json` (`0600`), syncing bounded cursor batches with enrolled sibling devices over mutually authenticated forward-secret `CompanionChannel` links while strictly refusing all Mainnet wallet keys, proofs, spends and raw secret material.
