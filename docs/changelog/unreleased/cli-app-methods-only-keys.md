---
section: Fixed / CLI
release: 1.21
---
- Over the CLI socket, `app.open`, `app.close`, `app.send`, `app.serve`, `app.served` and `app.unserve` refuse a key they do not take (code `bad_request`, exit 1), naming it and the keys they take (`details.unknown`, `details.takes`), before anything is opened, sent or served. Before, such a key was dropped and the call went ahead without it: `app.open` with `"no-card": true` (the command line's spelling, where the socket takes `noCard`) sent the app's card into the chat. `app.open` takes `chat`, `ref`, `noCard`; `app.close` `chat`, `ref`; `app.send` `chat`, `ref`, `data`; `app.serve` `bundle`, `grant`, `url`; `app.served` none; `app.unserve` `ref`. The `ghostly app` commands send only these keys and work as before.
