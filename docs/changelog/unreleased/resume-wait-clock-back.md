---
section: Fixed / Chat
---
- An app started again after it quit while a chat was live on Iroh or HyperDHT reconnects within seconds when that transport does not come up and the device's clock is set back as it starts (a boot's time correction). Before, its wait for that transport lasted as long as the clock went back: in a test with the clock set five minutes back, its offer to reconnect went out after almost seven minutes instead of ten seconds.
