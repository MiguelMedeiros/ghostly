---
section: Fixed / CLI
---
- A `ghostly file send` whose daemon (or one-shot) was killed while it copied the file into the profile, by `kill -9`,
  the system running out of memory or a power cut, left that partial copy in the profile's folder for good: no message
  named it and nothing removed it (186 MB of a 768 MiB file killed 1.5 s in). The next start of the profile now removes
  it. Files that were sent or received are not touched.
