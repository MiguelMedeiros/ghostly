---
section: Fixed / Website
---
- On ghostly.tools, a build of the site that requires the app store (as its image does) now stops when the store's
  index does not match its signature, or when none of the listed apps could be read or checked, instead of publishing
  an empty Apps list.
- On ghostly.tools, apps the store removed or revoked no longer take places among the 200 apps the Apps list shows, so
  a store with more listings shows up to 200 of its live apps.
- On ghostly.tools, the words of an app's Source, Website and Support links never carry the Unicode controls that
  change writing direction, which could reorder them and the arrow after them.
