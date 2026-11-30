---
section: Fixed / CLI
---
- `ghostly file save` on a disk that is filling up no longer leaves a file cut short while saying it saved it whole. It writes the rest of each part the disk took only partly, or fails as a full disk (naming the file) and leaves nothing behind, as `profile backup` and `profile restore` already do.
