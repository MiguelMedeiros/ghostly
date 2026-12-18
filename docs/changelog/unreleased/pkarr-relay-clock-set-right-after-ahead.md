---
section: Fixed / Relays
---
- A self-hosted Pkarr relay whose host clock ran ahead and was then set right (a relay started before its host's clock was synced) reads the host's time again within 10 minutes. Before, it kept reading the time that far ahead until it was restarted, so a device whose clock ran ahead could hold a record and every device with a right clock got 409 for it. A host clock set back is still carried forward for those 10 minutes, so new records are not refused right after a step back.
