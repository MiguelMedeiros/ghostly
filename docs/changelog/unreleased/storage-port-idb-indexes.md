---
section: For developers / Everywhere
---
- Define the engine `StoragePort` persistence interface (`@ghostly/browser/engine/storagePort`) and upgrade the peer IndexedDB schema to version 18 with sparse message indexes for payment ids (`byLinkPayment`), wire ids (`byLinkWire`) and resolved replies (`byLinkReplyTo`), plus indexed point lookups, bounded summary reads and cursor-paginated text search on `idbStoragePort`.
