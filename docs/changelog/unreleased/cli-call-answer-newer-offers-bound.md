---
section: Fixed / CLI
---
- `ghostly call answer` answers a contact's newer offers, heard while it makes its connection, on at most 4 new connections, as an answered call does after its answer went out. Past them the contact's offers on that call are ignored and the call ends as `failed` if it does not connect. Before, a contact whose app offered again at every connection kept `call answer` making new ones for as long as the offers came, with no time limit, since the call's 30 s connect timer only starts once its answer goes out.
