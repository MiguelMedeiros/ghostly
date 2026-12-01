---
section: Fixed / Everywhere
---
- In the browser extension, a shared app that redirects to its own address under another name for this machine (shared as `localhost:3000`, redirecting to `http://127.0.0.1:3000/dash`, or the reverse) now opens that page for the contact, instead of "The local service is not reachable". Allowing an app at `localhost`, `127.0.0.1` or `[::1]` now asks Chrome for all three names in one prompt, and gives them back together once no app is shared at any of them. Your contact still reaches only the address you shared. An app shared before this change gets the other two names the next time you share or allow one.
