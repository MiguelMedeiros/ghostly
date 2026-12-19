---
section: Fixed / Desktop
---
- On Linux, a contact's shared app that starts a worker from one of its scripts (`new Worker("/worker.js")`) can load the worker's other scripts (`importScripts`) and evaluate code there. The app's pages keep refusing `javascript:` links as before.
