---
section: Fixed / Groups
---
- A private group's save after messages arrive (at most about once a second) no longer writes again the name of
  everyone who was ever in the group, only the current members' names: in a group many people came and left, each such
  save wrote 2 KB after 32 members and 73 KB after 1,000. Names of people who left are kept with the group's record,
  as before, and stores written by earlier versions load all their names.
