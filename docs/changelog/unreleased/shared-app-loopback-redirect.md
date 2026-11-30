---
section: Fixed / Everywhere
---
- A shared app that redirects to its own address under the other name for this machine (shared as `localhost:3000`, redirecting to `http://127.0.0.1:3000/login`, or the reverse) now opens that page for the contact, instead of failing with "The service redirected outside of the shared target". The redirect still goes only to the shared app's port.
