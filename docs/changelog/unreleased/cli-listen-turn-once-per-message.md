---
section: Fixed / CLI
---
- `ghostly listen --turns` makes at most one agent turn per group message. Before, a member's reply that pressed a button of your question and was then edited to mention you made a second turn with another `id`, so a bot that dedupes on `id` answered twice. Such an edit is now only a `group.message.edited`, with no `group.mentioned`. In the same way, a press learned late on a message that already mentioned you is a `button.pressed` without the reply. An edit that adds a mention of you to a message that was not a turn yet still makes its one turn.
