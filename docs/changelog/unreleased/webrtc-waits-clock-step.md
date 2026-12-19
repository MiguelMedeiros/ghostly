---
section: Fixed / Transports
---
- A direct (WebRTC) connection is no longer misjudged when the device clock changes while it connects. Before, a clock set back took every failure in the next minute for a refused answer and offered again at once, without learning that the network blocks direct connections, and a clock set forward stopped a contact's new answer from going out while its offer still stood.
