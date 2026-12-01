---
section: For developers / Calls
release: 1.18
---
- Add `sanitizeGroupCallSdp` and `sanitizeGroupCallCandidate` to `@ghostly/core` (`packages/core/src/groupCallSdp.ts`) for peer-to-peer group calls: a Unified Plan offer or answer of up to four audio and video sections (microphone, camera, shared screen and its sound) is checked line by line and written out again, with one SHA-256 DTLS fingerprint, its BUNDLE matching the sections, no data channel, no address in `o=`, and with "Hide my IP from contacts" relay candidates only and no device address in `c=`, `a=rtcp` or `m=`. Trickled candidates lose their related address. `recommendedCameraMaxBitrateBps` and `SCREEN_SHARE_MAX_BITRATE_BPS` give per-peer send limits for a mesh of up to eight.
