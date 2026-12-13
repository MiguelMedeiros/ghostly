---
section: Fixed / CLI
---
- `ghostly call pipe` says why it stops when its daemon stops or dies during the call: "the call ended: its daemon stopped", with the command that starts it again. Before, `ghostly daemon stop` during a call made the pipe leave with exit 0 and no message.
