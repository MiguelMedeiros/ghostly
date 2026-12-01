---
section: Fixed / Apps
---
- The update check hashes a publisher's revocation file once, however many of its installed apps share the folder it sits in: with 20 such apps it hashed the same file 20 times, up to about 0.4 s of work on the page's thread per check.
