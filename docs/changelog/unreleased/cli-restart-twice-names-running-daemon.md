---
section: Fixed / CLI
---
- Two `ghostly daemon restart` run at the same time now both answer restarted, with the pid of the daemon that runs.
  The second one said the daemon was stopped and to start it again with `ghostly daemon --detach`, while the first
  one's new daemon was running, and that advice only answered busy. Its answer carries `concurrent: true`: another
  restart started that daemon.
