---
section: Fixed / Relays
---
- In a browser with a push relay set, a wake-up to a contact whose push service a page may not post to (Chrome's, Safari's) goes straight to the relay after the first one, instead of first trying the push service and waiting for the browser to refuse it every time: one round trip to the push service less before each wake-up (and its connection's handshake when it is cold), and no CORS errors in the page's console.
