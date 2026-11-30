---
section: Fixed / CLI
---
- `ghostly daemon --detach` and `ghostly daemon`, while a `ghostly listen` runs the profile as its daemon, no longer say
  "A daemon already runs": they name the listen and its process, and say that `ghostly daemon restart` puts a daemon in
  its place.
