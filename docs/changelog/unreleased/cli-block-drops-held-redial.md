---
section: Fixed / CLI
---
- `ghostly engine setContactBlocked` on a contact whose call came right after a missed one that barely rang (held back, with no ring) now drops that held call too. Before, its hang-up was no longer heard after the block, so for up to a minute after an unblock `ghostly call start` to that contact refused with `busy`, "The contact is calling: their call rings here", and a call long over rang (`call.incoming`), answered at once with `call auto on`.
