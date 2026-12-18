---
section: For developers / Dependencies
---
- The Desktop's Rust dependencies take their patch releases: tauri 2.12.7, serde 1.0.230, rand 0.10.5, rustls 0.23.49, cookie 0.18.4, tokio 1.54.2, sha2 0.11.3, fs4 1.1.1, icu_normalizer and icu_properties 2.4.0, jni 0.22.5, webrtc 0.21.4 and rcgen 0.14.12. rustls 0.23.49 deprecates its ring provider, which has no post-quantum key exchange, so the connection to your own LND node now uses its aws-lc-rs provider, the one iroh already builds in on every platform; the node's certificate is still pinned and checked as before. iroh stays at 1.5.0 here: it moves with the browsers' build in a change of its own.
