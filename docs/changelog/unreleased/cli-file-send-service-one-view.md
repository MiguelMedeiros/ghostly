---
section: Fixed / CLI
---
- `ghostly file send` to a chat or a group named by its id (`group:<id>` for a group), and `ghostly service share`,
  `service enable` and `service remove`, now read only that chat, group or the profile's services, through a daemon
  too, instead of building every chat's and group's view once per call (about 10 ms with 1,000 chats, more with
  more). A chat or group named otherwise is looked up once, as before. What they answer and refuse is the same.
