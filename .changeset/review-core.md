---
'@nicknisi/pi-review': minor
---

New package: a code review engine that depends on no host. `review(input, host)` takes a diff and a `Host` (how to run one read-only model session, how to read a file at the base commit) and returns one JSON `Result` with a 1 to 5 score, findings anchored to changed lines, and what was covered. It reads a repository's `.greptile/` config the way Greptile cascades it, gives every blocking finding a second look before it counts, and skips files that are unchanged since a prior result. This release is the engine only (`@nicknisi/pi-review/core`). The pi `/review` command comes next.
