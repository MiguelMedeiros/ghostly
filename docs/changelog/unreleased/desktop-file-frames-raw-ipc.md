---
section: Fixed / Desktop
---
- A file between two Desktop apps over Iroh or HyperDHT costs less CPU on both sides. Each 16 KiB piece of it went between the app's page and its native side as base64 text inside JSON, encoded and parsed on each side, every piece; it now goes as its bytes.
