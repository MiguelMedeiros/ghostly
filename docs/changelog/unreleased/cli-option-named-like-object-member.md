---
section: Fixed / CLI
---
- An option named like a member every JavaScript object has (`--constructor`, `--toString`, `--__proto__`, also as
  `--no-constructor`) is refused as `Unknown option --constructor for ghostly <command>`, as any other unknown option
  is. Before, the CLI took it silently and ran the command (`ghostly chat list --constructor x` listed the chats), or
  said `--valueOf needs a value`.
