---
section: Fixed / CLI
---
- `ghostly app served`, `ghostly app serve` and `ghostly app unserve` with no daemon running now answer
  `offered: false`, and no `restart`: with no daemon, no contact is offered apps, and there is no daemon to restart
  (the next `ghostly daemon` reads the list when it starts). Before, a profile with an app served answered
  `offered: true`, and a serve or unserve answered `restart: true`, so a bot read its app as offered while nothing
  was. The `--json` shape is unchanged (`restart` stays optional); through a running daemon the answers are as before.
