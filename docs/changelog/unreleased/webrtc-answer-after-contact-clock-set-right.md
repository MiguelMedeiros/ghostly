---
section: Fixed / Everywhere
---
- A chat whose contact's clock ran a few minutes ahead and was then set right connects over WebRTC again at once when this device makes the offer. Before, every answer the contact made to this device's offers was dropped until the contact's clock caught up with the time it had been showing, up to 10 minutes, and the chat stayed on another transport, or waited when WebRTC was its only one.
