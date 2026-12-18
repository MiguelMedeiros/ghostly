---
section: Fixed / Transports
---
- After the device's clock is set back (put right by the network as a laptop wakes, or by hand), a chat whose Iroh or HyperDHT listener failed to start tries again at its usual pace, and a group link waiting for a free listener keeps asking for one. Before, both stopped for as long as the clock had gone back (an hour, or a day), so a contact could not reach the chat over Iroh or the HyperDHT in that time. Listeners of contacts who are gone, a chat's claim on a listener after the relay dropped, and the wait before a quiet chat's listener can go to the chat in use also last their usual time instead of the whole step.
