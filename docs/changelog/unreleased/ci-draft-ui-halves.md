---
section: For developers / Tests
---
- A draft whose change reaches most of the UI's tests (a change to core code the UI imports, or to a widely used UI module) runs them in two halves cut by time on two of the draft tier's runners, the second on the runner the plan predicts lightest, instead of all of them on one runner for 7 to 12 minutes while the others finished 2 to 6 minutes earlier. A change that reaches a few UI tests still runs them on one runner.
