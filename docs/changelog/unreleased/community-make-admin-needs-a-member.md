---
section: Fixed / Groups
release: 1.22
---
- Handing a community's admin role on while nobody in the group is connected is refused now, as leaving is: "Nobody is online to take the hand-over. Try again in a moment." Before, the app said the member was the admin and the role went from this device, but it reached nobody until this device was online with a member again, so the group had no admin anyone could act as. In the CLI, `ghostly group admin` then exits 1 with the error code `unavailable` (`{"error": {"code": "unavailable", "message": ...}}` with `--json`), as `ghostly group leave` does in the same case, and says the next step, where it exited 0 and printed the group.
