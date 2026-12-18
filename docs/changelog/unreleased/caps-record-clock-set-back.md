---
section: Fixed / Transports
---
- After the device clock is set back (an automatic time correction, a wrong date put right), a change to how contacts reach you (a new HyperDHT key or Iroh relay) is announced to them at once, and your record keeps being refreshed every hour, also after a restart. Before, both waited as long as the clock went back: in a test with the clock set back an hour, a new HyperDHT key went out after 56 minutes, and with the clock set back a day neither the change nor the hourly refresh went out for a day, so contacts kept dialling the old address and chats stayed on the slower paths. A newer record a contact announces in that time is also read at once instead of after the step.
