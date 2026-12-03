---
'@nicknisi/pi-btw': patch
---

Create the session folder before writing a fork. pi 1.8 no longer creates it when a session is opened, so forking a session opened with `pi --session <path>` (or continued in another cwd) failed with ENOENT.
